import { beforeEach, describe, expect, it, vi } from "vitest"
import type { WorkflowDefinition } from "../../../shared/workflows"
import { serializeWorkflowExport } from "../../workflow-export"
import { importWorkflow } from "./workflows"

const { getDb, prepare, run } = vi.hoisted(() => {
  const run = vi.fn()
  const prepare = vi.fn(() => ({ run }))
  return { getDb: vi.fn(() => ({ prepare })), prepare, run }
})
vi.mock("../connection", () => ({ getDb }))

function definition(): WorkflowDefinition {
  return {
    id: "source",
    name: "Review",
    description: "Review changes",
    defaultObjective: "Find defects",
    viewInConversationSidebar: true,
    steps: [
      {
        id: "first",
        title: "Inspect",
        instructions: "Read the diff",
        accountId: "local-account",
        modelId: "local-model",
        agentName: "local-agent",
        skillName: "git-commit",
      },
      { id: "second", title: "Report", instructions: "Summarize findings" },
    ],
  }
}

beforeEach(() => vi.clearAllMocks())

describe("workflow import validation", () => {
  it("accepts valid validator settings and rejects invalid correction budgets", () => {
    const workflow = {
      id: "source", name: "Test", description: "", defaultObjective: "",
      steps: [{ id: "one", title: "One", instructions: "Do it", validateCompletion: true, maxCorrectionLoops: 2, validatorAccountId: "acct", validatorModelId: "model", validatorAgentName: "reviewer", effort: "low", validatorEffort: "xhigh" }],
    }
    expect(importWorkflow(workflow).steps[0]).toMatchObject({
      validateCompletion: true, maxCorrectionLoops: 2, validatorModelId: "model", validatorAgentName: "reviewer", effort: "low", validatorEffort: "xhigh",
    })
    expect(() => importWorkflow({ ...workflow, steps: [{ ...workflow.steps[0], effort: "HIGH!" }] })).toThrow("Invalid workflow")
    expect(() => importWorkflow({ ...workflow, steps: [{ ...workflow.steps[0], validatorEffort: 3 }] })).toThrow("Invalid workflow")
    expect(() => importWorkflow({ ...workflow, steps: [{ ...workflow.steps[0], maxCorrectionLoops: 11 }] })).toThrow("Invalid workflow")
  })

  it.each([
    [
      "missing step ID",
      () => {
        const source = definition()
        const { id: _id, ...step } = source.steps[0]
        return { ...source, steps: [step] }
      },
    ],
    [
      "empty step ID",
      () => {
        const source = definition()
        return { ...source, steps: [{ ...source.steps[0], id: "" }] }
      },
    ],
    [
      "duplicate step IDs",
      () => {
        const source = definition()
        return { ...source, steps: [source.steps[0], source.steps[0]] }
      },
    ],
    ["numeric workflow ID", () => ({ ...definition(), id: 123 })],
    [
      "invalid title",
      () => {
        const source = definition()
        return { ...source, steps: [{ ...source.steps[0], title: 123 }] }
      },
    ],
    ["unknown workflow field", () => ({ ...definition(), extra: true })],
    [
      "unknown step field",
      () => {
        const source = definition()
        return { ...source, steps: [{ ...source.steps[0], extra: true }] }
      },
    ],
  ])("rejects %s before accessing persistence", (_name, makeInput) => {
    expect(() => importWorkflow(makeInput())).toThrow("Invalid workflow")
    expect(getDb).not.toHaveBeenCalled()
    expect(prepare).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
  })

  it("inserts a copy with fresh IDs while preserving legacy optional selections", () => {
    const source = definition()
    const snapshot = structuredClone(source)
    const imported = importWorkflow(source)

    expect(source).toEqual(snapshot)
    expect(imported.id).not.toBe(source.id)
    expect(
      new Set([imported.id, ...imported.steps.map((step) => step.id)]).size
    ).toBe(3)
    imported.steps.forEach((step, index) => {
      expect(step.id).not.toBe(source.steps[index].id)
      expect({ ...step, id: source.steps[index].id }).toEqual(
        source.steps[index]
      )
    })
    expect({ ...imported, id: source.id, steps: source.steps }).toEqual(source)
    expect(prepare).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("INSERT INTO workflows")
    )
    expect(run).toHaveBeenCalledExactlyOnceWith(
      imported.id,
      source.name,
      source.description,
      source.defaultObjective,
      1,
      JSON.stringify(imported.steps)
    )
  })

  it("imports portable exports without model, account, or agent overrides", () => {
    const exported = JSON.parse(serializeWorkflowExport(definition()))
    const imported = importWorkflow(exported)
    expect(imported.steps).toEqual([
      {
        id: expect.any(String),
        title: "Inspect",
        instructions: "Read the diff",
        skillName: "git-commit",
      },
      {
        id: expect.any(String),
        title: "Report",
        instructions: "Summarize findings",
      },
    ])
    expect(run).toHaveBeenCalledOnce()
  })
})

it.each([123, "", "/git-commit", "git-commit\ninjected"])(
  "rejects invalid skill assignment %j",
  (skillName) => {
    const source = definition()
    expect(() =>
      importWorkflow({ ...source, steps: [{ ...source.steps[0], skillName }] })
    ).toThrow("Invalid workflow")
    expect(getDb).not.toHaveBeenCalled()
  }
)

it("preserves assigned skills through portable export and import", () => {
  const imported = importWorkflow(
    JSON.parse(serializeWorkflowExport(definition()))
  )
  expect(imported.steps[0].skillName).toBe("git-commit")
  expect(imported.steps[1].skillName).toBeUndefined()
})

describe("workflow browser and Electron capabilities", () => {
  it("round-trips capabilities through export and rejects unnormalized origins", () => {
    const workflow = definition()
    Object.assign(workflow.steps[0], {
      browser: true,
      allowedOrigins: ["http://localhost:5173", "https://staging.example.com"],
      browserEvaluate: false,
      electron: true,
      allowConsequential: false,
    })
    const imported = importWorkflow(JSON.parse(serializeWorkflowExport(workflow)))
    expect(imported.steps[0]).toMatchObject({
      browser: true,
      allowedOrigins: ["http://localhost:5173", "https://staging.example.com"],
      electron: true,
      allowConsequential: false,
    })
    // Older definitions carry no capability fields and stay off.
    expect(imported.steps[1].browser).toBeUndefined()
    for (const allowedOrigins of [
      ["http://localhost:5173/"],
      ["localhost:5173"],
      ["file:///tmp"],
      "http://localhost",
    ]) {
      const bad = definition()
      Object.assign(bad.steps[0], { browser: true, allowedOrigins })
      expect(() => importWorkflow(bad)).toThrow("Invalid workflow")
    }
    const bad = definition()
    Object.assign(bad.steps[0], { electron: "yes" })
    expect(() => importWorkflow(bad)).toThrow("Invalid workflow")
  })
})

it("round trips mixed command steps without embedding runtime workspace settings", () => {
  const source = definition()
  source.steps.splice(1, 0, { id: "cmd", type: "command", title: "Test", instructions: "", command: "npm test", timeoutMs: null, failurePolicy: "interpret" })
  const exported = serializeWorkflowExport(source)
  const imported = importWorkflow(JSON.parse(exported))
  expect(imported.steps.map((step) => step.type ?? "agent")).toEqual(["agent", "command", "agent"])
  expect(imported.steps[1]).toMatchObject({ command: "npm test", timeoutMs: null, failurePolicy: "interpret" })
  expect(exported).not.toContain("workspace")
  expect(imported.steps[1].id).not.toBe("cmd")
})
it.each([
  { command: "" }, { command: " " }, { command: 12 },
  { timeoutMs: 0 }, { timeoutMs: -1 }, { timeoutMs: 1.5 }, { timeoutMs: 5400001 }, { timeoutMs: "100" },
  { failurePolicy: null }, { failurePolicy: "ignore" }, { type: "shell" }, { workspace: "/private" },
])("rejects invalid imported command fields %j", (fields) => {
  const source = definition()
  expect(() => importWorkflow({ ...source, steps: [{ id: "cmd", title: "Test", type: "command", command: "npm test", ...fields }] })).toThrow("Invalid workflow")
})
it("accepts commands without irrelevant agent instructions and accepts default timeout/policy", () => {
  expect(importWorkflow({ ...definition(), steps: [{ id: "cmd", title: "Test", type: "command", command: "npm test" }] }).steps[0]).toMatchObject({ type: "command", command: "npm test" })
})
