# Workflow command steps

Issue 66 adds Command steps alongside Agent steps. Existing steps without a type keep Agent behavior. Command definitions store a title, command, timeout in milliseconds (default five minutes, maximum 90 minutes, null for no timeout), and failure policy. They do not store a workspace or model selection.

Each run snapshots the selected workspace and execution configuration. Commands use the existing environment's configured platform shell, sandbox and approval policy. Unattended commands that need authorization fail closed; this feature does not add approval grants or bypass hard blocks. A command-only workflow does not resolve a model or create agent conversations.

Stop is the default failure policy. Continue retains the failed result and progresses sequentially. Interpret does the same but requires a later Agent step; it does not skip intervening commands or introduce branching. Later workers and validators receive bounded results labeled untrusted execution data. Captured stdout and stderr share a 64 KiB budget, remain separate, and preserve exit code, signal, duration, timeout, termination, spawn/cleanup errors and truncation metadata. Live snapshots are throttled to ten updates per second and available through existing run polling.

Pause terminates the active command and waits for its exit/cleanup. Resume starts a new attempt with the saved command and runtime configuration; it cannot undo earlier side effects or promise exactly-once execution. Retry also preserves saved execution inputs. History retains the most recent ten previous attempts plus the current attempt. A continued failure is never rerun merely because a later step is resumed. Cleanup errors stop progression even under a continue policy.

## Verification

355 focused tests passed under the installed Electron runtime (the matching native-module ABI), including workflow services, import/export validation, editor interactions, run presentation regressions, Board commands, task runner, and real-process workspace/stream/timeout/cancellation checks. Separately, 210 environment, command-session and Board tests passed under Node, with 103 platform/native-dependent skips. TypeScript checking, production build and git diff whitespace checks passed.

The full Node test run reported 2516 passed, 734 skipped and one existing SQLite ABI mismatch failure. A full Electron-runtime run was attempted but exceeded the three-minute execution limit; targeted SQLite-backed workflow and task tests passed. The package declares no lint script. macOS was exercised; Windows/Linux runtime execution and interactive desktop QA were not performed.

The first pnpm typecheck invocation unexpectedly ran pnpm install/postinstall hooks and rebuilt the shared native dependencies. No dependency manifest or lockfile change resulted. All subsequent verification used direct installed binaries, without installing or rebuilding dependencies. The standard test wrapper was not used because it rebuilds shared native packages in place; Electron's Node mode allowed native-backed focused tests without another rebuild.
