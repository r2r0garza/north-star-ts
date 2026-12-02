import { spawn } from "child_process"
import type { ChildProcess } from "child_process"
import { randomUUID } from "crypto"
import { EventEmitter } from "events"
import { constants, lstatSync } from "fs"
import type { Dir } from "fs"
import {
  chmod as fsChmod,
  link as fsLink,
  lstat,
  mkdir as fsMkdir,
  open as fsOpen,
  opendir as fsOpendir,
  realpath,
  rename as fsRename,
  unlink as fsUnlink,
  writeFile,
} from "fs/promises"
import type { FileHandle } from "fs/promises"
import {
  basename,
  delimiter,
  isAbsolute,
  relative,
  resolve,
  join,
  sep,
  win32 as win32Path,
} from "path"
import { tmpdir } from "os"
import { StringDecoder } from "string_decoder"
import * as pty from "node-pty"
import { captureSpawn } from "./spawn-util"
import { hostCliEnv } from "./host-cli-env"
import {
  buildRipgrepArgs,
  parseRipgrepJson,
  throwForRipgrepExecutionFailure,
} from "./ripgrep"
import {
  assertLocalProfileSupported,
  buildDarwinSandboxProfile,
  sandboxExecPath,
} from "./local-profiles"
import { readHostTextLines } from "./read-text-lines"
import { resolveInWorkspace, resolveInWorkspaceReal } from "../tools/workspace"
import type {
  Environment,
  ExecFileOptions,
  ExecResult,
  ExecOptions,
  DirEntry,
  StatInfo,
  SearchOptions,
  SearchResult,
  ListDirOptions,
  ListDirResult,
  ReadTextLinesOptions,
  ReadTextLinesResult,
  SpawnCommandOptions,
  CommandSessionHandle,
  CommandChunk,
  CommandExit,
  CommandCleanupError,
  LocalRuntimeProfile,
  WindowsShell,
} from "./types"

export function normalizeHostShellCommand(
  command: string,
  platform: NodeJS.Platform = process.platform
): string {
  if (platform !== "win32") return command
  // Windows commonly has no `python3.exe` on PATH, or has the Microsoft Store
  // app-execution alias that exits without useful captured output. Prefer the
  // Python Launcher, which is the standard way to request Python 3 on Windows.
  return command.replace(/^(\s*)python3(?:\.exe)?\b/i, "$1py -3")
}

// PowerShell for a board column's command on Windows (ExecOptions.windowsShell).
// pwsh (PowerShell 7+) when it's on PATH, else in its standard install folder
// (Program Files\PowerShell\7, which an install that skipped PATH still uses and
// VS Code also checks), else the Windows PowerShell 5.1 that ships with
// Windows. Looked up in the env the command runs with, whose keys may be
// spelled `Path` / `ProgramFiles` once copied out of process.env.
//
// lstat, not existsSync: a Microsoft Store install puts pwsh.exe on PATH as an
// app execution alias (WindowsApps\pwsh.exe), which stat/existsSync report as
// missing (EACCES) even though spawning it works.
function pathEntryExists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

export function resolveWindowsPowerShell(
  env: NodeJS.ProcessEnv,
  exists: (path: string) => boolean = pathEntryExists
): string {
  const get = (name: string) => {
    const key = Object.keys(env).find(
      (k) => k.toUpperCase() === name.toUpperCase()
    )
    return (key ? env[key] : undefined)?.trim() || undefined
  }
  const pathDirs = (get("PATH") ?? "").split(";").map((d) => d.trim())
  // ProgramW6432 is the 64-bit Program Files even from a 32-bit process.
  const installDirs = [get("ProgramW6432"), get("ProgramFiles")].map(
    (root) => root && win32Path.join(root, "PowerShell", "7")
  )
  for (const dir of [...pathDirs, ...installDirs]) {
    if (!dir) continue
    const pwsh = win32Path.join(dir, "pwsh.exe")
    if (exists(pwsh)) return pwsh
  }
  return "powershell.exe"
}

// The argv after the PowerShell executable.
//
// The user's profile loads (no -NoProfile), for board column commands and an
// agent's commands alike, so they see the same env vars, PATH entries, modules
// and aliases as the user's own PowerShell terminal.
//
// `interactive`: a PTY session the agent answers through write_stdin needs
// PowerShell's own prompts (Read-Host, confirmations) to work; everything else
// gets -NonInteractive so a prompt (the profile's included) fails instead of
// hanging.
//
// -Command reports only success (0) or failure (1), so the appended line
// passes a native program's own exit code through when the command's last step
// failed.
export function windowsPowerShellArgs(
  command: string,
  opts: { interactive?: boolean } = {}
): string[] {
  return [
    "-NoLogo",
    ...(opts.interactive ? [] : ["-NonInteractive"]),
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    `${command}\nif (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }`,
  ]
}

// How the system prompt names the Windows shell an agent's commands run under,
// so the model writes commands in its syntax.
export function windowsShellLabel(
  shell: WindowsShell,
  env: NodeJS.ProcessEnv = process.env,
  exists?: (path: string) => boolean
): string {
  if (shell === "cmd") return "Command Prompt (cmd.exe)"
  return /pwsh\.exe$/i.test(resolveWindowsPowerShell(env, exists))
    ? "PowerShell 7+ (pwsh)"
    : "Windows PowerShell 5.1 (no && or ||; use ; or if ($?) { ... })"
}

function quoteWindowsArg(arg: string): string {
  return `"${arg.replace(/"/g, '\\"')}"`
}

// Electron's module resolver returns virtual `app.asar/...` paths even for
// files that electron-builder placed beside the archive in
// `app.asar.unpacked`. Node's spawn cannot execute through the virtual archive
// path, so point executable paths at their real on-disk location. Match both
// path separators so this stays testable and works on every packaged target.
export function normalizeAsarUnpackedExecutablePath(path: string): string {
  return path.replace(/([\\/])app\.asar([\\/])/g, "$1app.asar.unpacked$2")
}

type SpawnFn = typeof spawn

export function applyEnvOverlay(
  env: NodeJS.ProcessEnv,
  overlay: LocalEnvOverlay | undefined
): NodeJS.ProcessEnv {
  if (!overlay) return env
  const prepend = new Set(overlay.prependPath)
  const rest = (env.PATH ?? "")
    .split(delimiter)
    .filter((p) => p && !prepend.has(p))
  return {
    ...env,
    ...overlay.vars,
    PATH: [...overlay.prependPath, ...rest].join(delimiter),
  }
}

// The TTY path runs through the user's login shell (`$SHELL -lc`), and on macOS
// the login profile's path_helper moves every inherited PATH entry behind the
// system dirs, so a prepended dir ends up last. Re-prepend it inside the
// command. The captured paths use /bin/sh -c, which sources nothing, and
// Windows has no such reordering.
export function reassertPathPrepend(
  command: string,
  overlay: LocalEnvOverlay | undefined,
  platform: NodeJS.Platform = process.platform,
  shell: string = process.env.SHELL || "sh"
): string {
  if (!overlay || overlay.prependPath.length === 0 || platform === "win32") {
    return command
  }
  const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`
  if (basename(shell) === "fish") {
    return `set -gx PATH ${overlay.prependPath.map(quote).join(" ")} $PATH; ${command}`
  }
  return `export PATH=${quote(overlay.prependPath.join(":"))}:"$PATH"; ${command}`
}

// Extra environment layered over the host environment for every command this
// instance runs. Used by interactive chat turns to put the app's Python venv
// first on PATH (src/main/python/chat-venv.ts).
export interface LocalEnvOverlay {
  prependPath: string[]
  vars: Record<string, string>
}

interface LocalEnvironmentDeps {
  resolveRipgrepPath?: () => string
  spawn?: SpawnFn
  hostCliEnv?: typeof hostCliEnv
  envOverlay?: LocalEnvOverlay
  platform?: NodeJS.Platform
  searchTimeoutMs?: number
  searchMaxOutputBytes?: number
  unlinkTempFile?: (path: string) => Promise<void>
  beforeLocalFileSyscall?: (op: string, path: string) => Promise<void>
  openNoFollow?: (
    path: string,
    flags: number,
    mode?: number
  ) => Promise<FileHandle>
  opendir?: (path: string) => Promise<Dir>
  pathExists?: (path: string) => boolean
  // Windows host only: the shell spawnCommand (an agent's own commands) runs
  // under. Omitted = cmd.exe. exec() is not affected: its callers (board
  // intake, dashboards) choose per call through ExecOptions.windowsShell.
  windowsShell?: WindowsShell
}

function resolveRipgrepPath(): string {
  try {
    // Dynamic require keeps dev/test usable before node_modules is installed and
    // lets electron-builder unpack the packaged binary from node_modules.
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require("@vscode/ripgrep") as { rgPath?: string }
    if (mod.rgPath) return normalizeAsarUnpackedExecutablePath(mod.rgPath)
  } catch {
    // Fall through to PATH lookup for development and focused tests.
  }
  return "rg"
}

function shellForCommand(
  command: string,
  platform: NodeJS.Platform = process.platform
): { file: string; args: string[] } {
  if (platform === "win32") {
    return {
      file: process.env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", command],
    }
  }
  return { file: process.env.SHELL || "sh", args: ["-lc", command] }
}

function shellForCapturedCommand(
  command: string,
  platform: NodeJS.Platform = process.platform
): { file: string; args: string[] } {
  if (platform === "win32") return shellForCommand(command, platform)
  return { file: "/bin/sh", args: ["-c", command] }
}

export function materializePythonHeredocCommand(
  command: string,
  scriptPath: string,
  platform: NodeJS.Platform = process.platform
): { command: string; script: string } | null {
  if (platform !== "win32") return null

  const start = command.match(
    /^\s*(python3(?:\.exe)?|python(?:\.exe)?|py(?:\.exe)?(?:\s+-3)?)\s+-\s+<<-?\s*(?:"([^"]+)"|'([^']+)'|([^\s]+))[ \t]*(?:\r?\n)/i
  )
  if (!start) return null

  const interpreter = start[1]
  const delimiter = start[2] ?? start[3] ?? start[4]
  const rest = command.slice(start[0].length)
  const lines = rest.split(/\r?\n/)
  const end = lines.findIndex((line) => line.trim() === delimiter)
  if (end < 0) return null

  const trailing = lines
    .slice(end + 1)
    .join("\n")
    .trim()
  if (trailing) return null

  const runner = normalizeHostShellCommand(
    `${interpreter} ${quoteWindowsArg(scriptPath)}`,
    platform
  )
  return { command: runner, script: lines.slice(0, end).join("\n") }
}

// The default backend: runs file ops through workspace path resolvers, while
// shell commands execute under the selected Local runtime profile. `host-access`
// runs directly on the host with `cwd` set to the workspace; stronger labels are
// accepted only when backed by a dependable OS adapter.
// This is a behavior-preserving wrapper over exactly what the tools did before
// this seam existed — fs/promises, child_process.spawn, and the workspace path
// resolvers — so existing tool tests pass unchanged.
export class LocalEnvironment implements Environment {
  constructor(
    private readonly workspace: string,
    private readonly profile: LocalRuntimeProfile = "host-access",
    private readonly deps: LocalEnvironmentDeps = {}
  ) {
    assertLocalProfileSupported(profile)
  }

  get localRuntimeProfile(): LocalRuntimeProfile {
    return this.profile
  }

  // The shell an agent's own commands (spawnCommand) run under, so a tool that
  // builds a command line can quote its arguments for it: sh off Windows, else
  // the conversation's Windows shell setting.
  get commandShell(): "sh" | WindowsShell {
    if (this.commandPlatform() !== "win32") return "sh"
    return this.deps.windowsShell === "powershell" &&
      this.profile === "host-access"
      ? "powershell"
      : "cmd"
  }

  // The same profile and deps (env overlay included) rooted at another
  // directory. Chat has no workspace, so its commands are rooted in the
  // conversation's scratch dir this way (tools/chat_shell.ts).
  withWorkspace(workspace: string): LocalEnvironment {
    return new LocalEnvironment(workspace, this.profile, this.deps)
  }

  resolve(path: string): Promise<string> {
    return resolveInWorkspaceReal(this.workspace, path)
  }

  resolveLexical(path: string): string {
    return resolveInWorkspace(this.workspace, path)
  }

  readFile(path: string): Promise<Buffer> {
    return safeReadFile(this.workspace, path, this.deps)
  }

  readTextLines(
    path: string,
    opts: ReadTextLinesOptions
  ): Promise<ReadTextLinesResult> {
    return safeReadTextLines(this.workspace, path, opts, this.deps)
  }

  writeFile(path: string, data: string): Promise<void> {
    this.assertWritable(path)
    return safeWriteFile(this.workspace, path, data, this.deps)
  }

  chmod(path: string, mode: number): Promise<void> {
    this.assertWritable(path)
    return safeChmod(this.workspace, path, mode, this.deps)
  }

  rename(from: string, to: string): Promise<void> {
    this.assertWritable(from)
    this.assertWritable(to)
    return safeRename(this.workspace, from, to, this.deps)
  }

  renameNoReplace(from: string, to: string): Promise<void> {
    this.assertWritable(from)
    this.assertWritable(to)
    return safeRenameNoReplace(this.workspace, from, to, this.deps)
  }

  installFileNoReplace(from: string, to: string): Promise<void> {
    this.assertWritable(from)
    this.assertWritable(to)
    return safeLink(this.workspace, from, to, this.deps)
  }

  removeFile(path: string): Promise<void> {
    this.assertWritable(path)
    return safeUnlink(this.workspace, path, this.deps)
  }

  removeDirectory(
    path: string,
    opts: { recursive?: boolean } = {}
  ): Promise<void> {
    this.assertWritable(path)
    return safeRemoveDirectory(this.workspace, path, opts, this.deps)
  }

  async mkdir(path: string): Promise<void> {
    this.assertWritable(path)
    await safeMkdir(this.workspace, path, this.deps)
  }

  async mkdirp(path: string): Promise<void> {
    this.assertWritable(path)
    await safeMkdirp(this.workspace, path, this.deps)
  }

  async stat(path: string): Promise<StatInfo> {
    const info = await safeStat(this.workspace, path, this.deps)
    return {
      size: info.size,
      mode: info.mode,
      mtimeMs: info.mtimeMs,
      isFile: () => info.type === "file",
      isDirectory: () => info.type === "dir",
    }
  }

  readdir(path: string): Promise<DirEntry[]> {
    return safeReaddir(this.workspace, path, this.deps)
  }

  listDir(path: string, opts: ListDirOptions): Promise<ListDirResult> {
    return safeListDir(this.workspace, path, opts, this.deps)
  }

  // Run `command` through the user's shell with `opts.cwd` as its working
  // directory. The capture/cap/timeout/abort logic lives in captureSpawn
  // (shared with the container backend); this just spawns the process. stdin is
  // closed so the command can't block waiting for input.
  //
  // `detached: true` makes the child its own process-group leader, so on abort or
  // timeout captureSpawn can SIGKILL the whole group (killGroup) — otherwise a
  // `shell: true` command that forked children (a pipeline, `npm run build` → node)
  // would orphan them when only the sh wrapper is killed. We keep stdio piped (the
  // parent holds the handles) and deliberately do NOT call child.unref(): the child
  // stays tied to this turn, not surviving it.
  //
  // Windows does not support POSIX process groups/negative-PID kills. More
  // importantly, `detached: true` gives the shell a separate console there, which
  // can make simple commands appear to run while returning no captured bytes.
  // Keep the shell attached on Windows and let captureSpawn use taskkill for
  // timeout/abort cleanup.
  async exec(command: string, opts: ExecOptions): Promise<ExecResult> {
    let cleanupPath: string | null = null
    const platform = this.deps.platform ?? process.platform
    let commandToRun = normalizeHostShellCommand(command, platform)
    const scriptPath = join(
      tmpdir(),
      `cowork-python-heredoc-${randomUUID()}.py`
    )
    const materialized = materializePythonHeredocCommand(
      command,
      scriptPath,
      platform
    )
    if (materialized) {
      await writeFile(scriptPath, materialized.script, "utf8")
      cleanupPath = scriptPath
      commandToRun = materialized.command
    }

    const env = { ...(await this.hostEnv()), ...(opts.env ?? {}) }
    // PowerShell is spawned directly (no `shell: true`, which is always cmd).
    // Attached like cmd, so captureSpawn's taskkill /T reaps its tree.
    const child =
      platform === "win32" && opts.windowsShell === "powershell"
        ? this.commandSpawn()(
            resolveWindowsPowerShell(env, this.deps.pathExists),
            windowsPowerShellArgs(commandToRun),
            {
              cwd: opts.cwd,
              shell: false,
              detached: false,
              stdio: ["ignore", "pipe", "pipe"],
              env,
            }
          )
        : this.spawnShell(
            commandToRun,
            opts.cwd,
            ["ignore", "pipe", "pipe"],
            env
          )
    try {
      const result = await captureSpawn(child, { ...opts, killGroup: true })
      if (!cleanupPath) return result
      const cleanupError = await this.cleanupTempFile(cleanupPath)
      cleanupPath = null
      return cleanupError ? { ...result, cleanupError } : result
    } finally {
      if (cleanupPath) await this.cleanupTempFile(cleanupPath)
    }
  }

  async execFile(
    file: string,
    args: string[],
    opts: ExecFileOptions
  ): Promise<ExecResult> {
    const child = this.commandSpawn()(file, args, {
      cwd: opts.cwd,
      shell: false,
      detached: this.commandPlatform() !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      // An explicit opts.env keeps its documented precedence: it layers over the
      // normalized host environment rather than replacing it.
      env: { ...(await this.hostEnv()), ...(opts.env ?? {}) },
    })
    return captureSpawn(child, { ...opts, killGroup: true })
  }

  async spawnCommand(
    command: string,
    opts: SpawnCommandOptions
  ): Promise<CommandSessionHandle> {
    let cleanupPath: string | null = null
    const platform = this.deps.platform ?? process.platform
    let commandToRun = normalizeHostShellCommand(command, platform)
    const scriptPath = join(
      tmpdir(),
      `cowork-python-heredoc-${randomUUID()}.py`
    )
    const materialized = materializePythonHeredocCommand(
      command,
      scriptPath,
      platform
    )
    if (materialized) {
      await writeFile(scriptPath, materialized.script, "utf8")
      cleanupPath = scriptPath
      commandToRun = materialized.command
    }

    const hostEnv = await this.hostEnv()

    let handle: CommandSessionHandle
    if (opts.tty) {
      const shell =
        this.agentPowerShell(commandToRun, hostEnv, true) ??
        this.shellInvocation(
          reassertPathPrepend(commandToRun, this.deps.envOverlay, platform),
          false,
          opts.readOnlyPaths
        )
      try {
        const term = pty.spawn(shell.file, shell.args, {
          name: "xterm-256color",
          cols: 80,
          rows: 24,
          cwd: opts.cwd,
          env: { ...hostEnv, TERM: "xterm-256color" },
        })
        handle = new PtyCommandHandle(term, opts.signal)
      } catch (error) {
        if (cleanupPath) await this.cleanupTempFile(cleanupPath)
        throw error
      }
      return cleanupPath
        ? new CleanupCommandHandle(handle, cleanupPath, (path) =>
            this.cleanupTempFile(path)
          )
        : handle
    }

    try {
      // PowerShell is spawned directly (no `shell: true`, which is always cmd)
      // and attached like cmd, so the handle's taskkill /T reaps its tree.
      const powershell = this.agentPowerShell(commandToRun, hostEnv, false)
      const child = powershell
        ? this.commandSpawn()(powershell.file, powershell.args, {
            cwd: opts.cwd,
            shell: false,
            detached: false,
            stdio: ["pipe", "pipe", "pipe"],
            env: hostEnv,
          })
        : this.spawnShell(
            commandToRun,
            opts.cwd,
            ["pipe", "pipe", "pipe"],
            hostEnv,
            opts.readOnlyPaths
          )
      handle = new ChildProcessCommandHandle(child, {
        killGroup: true,
        signal: opts.signal,
      })
    } catch (error) {
      if (cleanupPath) await this.cleanupTempFile(cleanupPath)
      throw error
    }
    return cleanupPath
      ? new CleanupCommandHandle(handle, cleanupPath, (path) =>
          this.cleanupTempFile(path)
        )
      : handle
  }

  // The PowerShell invocation for one of the agent's own commands, or null when
  // it runs through the default shell (off Windows, or cmd chosen). Local
  // profiles other than host-access are unavailable on Windows, so this never
  // bypasses a sandbox.
  private agentPowerShell(
    command: string,
    env: NodeJS.ProcessEnv,
    interactive: boolean
  ): { file: string; args: string[] } | null {
    if (
      this.commandPlatform() !== "win32" ||
      this.deps.windowsShell !== "powershell" ||
      this.profile !== "host-access"
    )
      return null
    return {
      file: resolveWindowsPowerShell(env, this.deps.pathExists),
      args: windowsPowerShellArgs(command, { interactive }),
    }
  }

  commandPlatform(): NodeJS.Platform {
    return this.deps.platform ?? process.platform
  }

  private async cleanupTempFile(
    path: string
  ): Promise<CommandCleanupError | undefined> {
    try {
      await (this.deps.unlinkTempFile ?? fsUnlink)(path)
      return undefined
    } catch (error) {
      return {
        path,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }

  private commandSpawn(): SpawnFn {
    return this.deps.spawn ?? spawn
  }

  // The environment every Local command runs under. Resolving it means spawning
  // a login shell, so it is memoized per instance on top of the process-wide
  // cache in hostCliEnv() — a LocalEnvironment is constructed per tool call in
  // several places, and none of them should pay for a second probe.
  //
  // The constructor cannot await, so this is lazy rather than injected: every
  // command entry point is already async. A probe failure must never make
  // commands unavailable, so it degrades to the inherited environment.
  private hostEnvPromise?: Promise<NodeJS.ProcessEnv>
  private hostEnv(): Promise<NodeJS.ProcessEnv> {
    this.hostEnvPromise ??= (this.deps.hostCliEnv ?? hostCliEnv)()
      .catch(() => ({ ...process.env }))
      .then((env) => applyEnvOverlay(env, this.deps.envOverlay))
    return this.hostEnvPromise
  }

  // Grep the workspace through ripgrep, parsing `--json` so file names and
  // content are never split with ad-hoc delimiters. Patterns/globs are argv data.
  async search(opts: SearchOptions): Promise<SearchResult> {
    const spawnFn = this.deps.spawn ?? spawn
    const root = await scopedPathForSyscall(
      this.workspace,
      opts.root,
      "search",
      {
        requireLeaf: true,
        requireDirectory: true,
      },
      this.deps
    )
    const child = spawnFn(
      (this.deps.resolveRipgrepPath ?? resolveRipgrepPath)(),
      buildRipgrepArgs({ ...opts, root }).map((arg) =>
        arg === root ? "." : arg
      ),
      {
        cwd: root,
        shell: false,
        detached: this.commandPlatform() !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        // Normally resolveRipgrepPath returns the packaged absolute path and this
        // is immaterial; it matters for the "rg" PATH fallback used in dev.
        env: await this.hostEnv(),
      }
    )
    const res = await captureSpawn(child, {
      timeoutMs: this.deps.searchTimeoutMs ?? 30_000,
      maxOutputBytes: this.deps.searchMaxOutputBytes ?? 16 * 1024 * 1024,
      signal: opts.signal,
      killGroup: true,
    })
    throwForRipgrepExecutionFailure(
      res.exitCode === 127
        ? {
            ...res,
            exitCode: null,
            spawnError:
              res.stderr?.toString("utf8").trim() ||
              res.stdout.toString("utf8").trim(),
          }
        : res
    )
    return absolutizeSearchPaths(
      parseRipgrepJson(res.stdout, opts, res),
      opts.root
    )
  }

  async dispose(): Promise<void> {
    // Nothing to clean up on the host.
  }

  private shellInvocation(
    command: string,
    captured = true,
    readOnlyPaths: string[] = []
  ): { file: string; args: string[] } {
    const platform = this.commandPlatform()
    const shell = captured
      ? shellForCapturedCommand(command, platform)
      : shellForCommand(command, platform)
    if (this.profile === "host-access") return shell
    if (process.platform !== "darwin") {
      throw new Error(`Local profile is unavailable: ${this.profile}`)
    }
    return {
      file: sandboxExecPath(),
      args: [
        "-p",
        buildDarwinSandboxProfile(this.profile, this.workspace, readOnlyPaths),
        shell.file,
        ...shell.args,
      ],
    }
  }

  // `env` is passed explicitly rather than inherited: a GUI-launched Electron
  // process carries a minimal PATH, so the captured shell (/bin/sh -c, which
  // sources nothing) would otherwise miss anything the user installed through
  // their login shell. The sandboxed branch needs it for the same reason — the
  // seatbelt profile restricts writes and network, not executable lookup.
  private spawnShell(
    command: string,
    cwd: string,
    stdio: ["ignore" | "pipe", "pipe", "pipe"] | ["pipe", "pipe", "pipe"],
    env: NodeJS.ProcessEnv,
    readOnlyPaths: string[] = []
  ): ChildProcess {
    if (this.profile === "host-access") {
      return this.commandSpawn()(command, {
        cwd,
        shell: true,
        detached: this.commandPlatform() !== "win32",
        stdio,
        env,
      })
    }
    const shell = this.shellInvocation(command, true, readOnlyPaths)
    return this.commandSpawn()(shell.file, shell.args, {
      cwd,
      shell: false,
      detached: this.commandPlatform() !== "win32",
      stdio,
      env,
    })
  }

  private assertWritable(path: string): void {
    if (this.profile === "host-access") return
    if (this.profile === "read-only") {
      throw new Error("Local read-only profile blocks filesystem writes.")
    }
    if (!isInside(this.workspace, path) && !isInside(tmpdir(), path)) {
      throw new Error(
        "Local workspace-write profile blocks writes outside the workspace."
      )
    }
  }
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child))
  return rel === "" || (!isParentTraversal(rel) && !isAbsolute(rel))
}

function isParentTraversal(rel: string): boolean {
  return rel === ".." || rel.startsWith(`..${sep}`)
}

interface ScopedPathOptions {
  requireLeaf?: boolean
  requireDirectory?: boolean
  allowMissingLeaf?: boolean
}

async function assertScopedLocalPath(
  workspace: string,
  path: string,
  opts: ScopedPathOptions = {}
): Promise<string> {
  const lexicalRoot = resolve(workspace)
  const root = await realpath(workspace)
  const lexicalTarget = resolve(path)
  const target = isInside(lexicalRoot, lexicalTarget)
    ? join(root, relative(lexicalRoot, lexicalTarget))
    : lexicalTarget
  if (!isInside(root, target)) {
    throw new Error(
      `Path "${path}" is outside the workspace and is not allowed.`
    )
  }

  const rootStat = await lstat(root)
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error("Workspace root is not a real directory.")
  }

  const rel = relative(root, target)
  const parts = rel ? rel.split(/[\\/]+/).filter(Boolean) : []
  let current = root
  const requiredParts =
    opts.allowMissingLeaf && parts.length > 0 ? parts.slice(0, -1) : parts

  for (const part of requiredParts) {
    current = join(current, part)
    const stat = await lstat(current)
    if (stat.isSymbolicLink()) {
      throw new Error(
        `Path "${path}" resolves through a symlink and is not allowed.`
      )
    }
    if (!stat.isDirectory() && current !== target) {
      throw new Error(`Path "${path}" has a non-directory parent.`)
    }
  }

  if (opts.allowMissingLeaf && parts.length > 0) {
    try {
      const leafStat = await lstat(target)
      if (leafStat.isSymbolicLink()) {
        throw new Error(
          `Path "${path}" resolves through a symlink and is not allowed.`
        )
      }
      if (opts.requireDirectory && !leafStat.isDirectory()) {
        throw new Error(`Path "${path}" is not a directory.`)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
    return target
  }

  if (opts.requireLeaf || opts.requireDirectory) {
    const leafStat = await lstat(target)
    if (leafStat.isSymbolicLink()) {
      throw new Error(
        `Path "${path}" resolves through a symlink and is not allowed.`
      )
    }
    if (opts.requireDirectory && !leafStat.isDirectory()) {
      throw new Error(`Path "${path}" is not a directory.`)
    }
  }

  return target
}

async function scopedPathForSyscall(
  workspace: string,
  path: string,
  op: string,
  opts: ScopedPathOptions,
  deps: LocalEnvironmentDeps
): Promise<string> {
  const target = await assertScopedLocalPath(workspace, path, opts)
  await deps.beforeLocalFileSyscall?.(op, target)
  return assertScopedLocalPath(workspace, target, opts)
}

async function safeOpenNoFollow(
  path: string,
  flags: number,
  deps: LocalEnvironmentDeps,
  mode?: number
) {
  return (deps.openNoFollow ?? fsOpen)(path, flags | constants.O_NOFOLLOW, mode)
}

async function safeReadFile(
  workspace: string,
  path: string,
  deps: LocalEnvironmentDeps
): Promise<Buffer> {
  const target = await scopedPathForSyscall(
    workspace,
    path,
    "readFile",
    {
      requireLeaf: true,
    },
    deps
  )
  const handle = await safeOpenNoFollow(target, constants.O_RDONLY, deps)
  try {
    return await handle.readFile()
  } finally {
    await handle.close()
  }
}

async function safeReadTextLines(
  workspace: string,
  path: string,
  opts: ReadTextLinesOptions,
  deps: LocalEnvironmentDeps
): Promise<ReadTextLinesResult> {
  const target = await scopedPathForSyscall(
    workspace,
    path,
    "readFile",
    {
      requireLeaf: true,
    },
    deps
  )
  const stat = await lstat(target)
  const handle = await safeOpenNoFollow(target, constants.O_RDONLY, deps)
  try {
    return await readHostTextLines(handle, stat.size, opts)
  } finally {
    await handle.close()
  }
}

async function safeStat(
  workspace: string,
  path: string,
  deps: LocalEnvironmentDeps
): Promise<{ size: number; mode: number; mtimeMs: number; type: string }> {
  const target = await scopedPathForSyscall(
    workspace,
    path,
    "stat",
    {
      requireLeaf: true,
    },
    deps
  )
  const stat = await lstat(target)
  return {
    size: stat.size,
    mode: stat.mode & 0o777,
    mtimeMs: stat.mtimeMs,
    type: stat.isDirectory() ? "dir" : stat.isFile() ? "file" : "other",
  }
}

async function safeReaddir(
  workspace: string,
  path: string,
  deps: LocalEnvironmentDeps
): Promise<DirEntry[]> {
  const result = await safeListDir(workspace, path, {}, deps)
  return result.entries
}

async function safeListDir(
  workspace: string,
  path: string,
  opts: Partial<ListDirOptions>,
  deps: LocalEnvironmentDeps
): Promise<ListDirResult> {
  const target = await scopedPathForSyscall(
    workspace,
    path,
    "listDir",
    {
      requireLeaf: true,
      requireDirectory: true,
    },
    deps
  )
  const entries: DirEntry[] = []
  let totalBytes = 0
  let truncated = false
  let capReason: ListDirResult["capReason"] | undefined

  const dir = await (deps.opendir ?? fsOpendir)(target)
  try {
    for await (const entry of dir) {
      const nameBytes = Buffer.byteLength(entry.name, "utf8")
      if (
        opts.maxBytes != null &&
        entries.length > 0 &&
        totalBytes + nameBytes > opts.maxBytes
      ) {
        truncated = true
        capReason = "nameBytes"
        break
      }
      entries.push({
        name: entry.name,
        isFile: () => entry.isFile(),
        isDirectory: () => entry.isDirectory(),
      })
      totalBytes += nameBytes
      if (opts.maxEntries != null && entries.length >= opts.maxEntries) {
        truncated = true
        capReason = "entryCount"
        break
      }
    }
  } finally {
    await dir.close().catch(() => {})
  }

  return { entries, truncated, capReason }
}

async function safeWriteFile(
  workspace: string,
  path: string,
  data: string,
  deps: LocalEnvironmentDeps
): Promise<void> {
  const target = await scopedPathForSyscall(
    workspace,
    path,
    "writeFile",
    {
      allowMissingLeaf: true,
    },
    deps
  )
  const handle = await safeOpenNoFollow(
    target,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC,
    deps,
    0o666
  )
  try {
    await handle.writeFile(data, "utf8")
  } finally {
    await handle.close()
  }
}

async function safeChmod(
  workspace: string,
  path: string,
  mode: number,
  deps: LocalEnvironmentDeps
): Promise<void> {
  const target = await scopedPathForSyscall(
    workspace,
    path,
    "chmod",
    {
      requireLeaf: true,
    },
    deps
  )
  await fsChmod(target, mode)
}

async function safeRename(
  workspace: string,
  from: string,
  to: string,
  deps: LocalEnvironmentDeps
): Promise<void> {
  const source = await scopedPathForSyscall(
    workspace,
    from,
    "rename:source",
    {
      requireLeaf: true,
    },
    deps
  )
  const target = await scopedPathForSyscall(
    workspace,
    to,
    "rename:target",
    {
      allowMissingLeaf: true,
    },
    deps
  )
  await fsRename(source, target)
}

async function safeRenameNoReplace(
  workspace: string,
  from: string,
  to: string,
  deps: LocalEnvironmentDeps
): Promise<void> {
  const source = await scopedPathForSyscall(
    workspace,
    from,
    "rename:source",
    {
      requireLeaf: true,
    },
    deps
  )
  const target = await scopedPathForSyscall(
    workspace,
    to,
    "rename:target",
    {
      allowMissingLeaf: true,
    },
    deps
  )
  try {
    await lstat(target)
    const error = new Error(
      `Path "${to}" already exists.`
    ) as NodeJS.ErrnoException
    error.code = "EEXIST"
    throw error
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
  await fsRename(source, target)
}

async function safeLink(
  workspace: string,
  from: string,
  to: string,
  deps: LocalEnvironmentDeps
): Promise<void> {
  const source = await scopedPathForSyscall(
    workspace,
    from,
    "link:source",
    {
      requireLeaf: true,
    },
    deps
  )
  const target = await scopedPathForSyscall(
    workspace,
    to,
    "link:target",
    {
      allowMissingLeaf: true,
    },
    deps
  )
  await fsLink(source, target)
}

async function safeUnlink(
  workspace: string,
  path: string,
  deps: LocalEnvironmentDeps
): Promise<void> {
  const target = await scopedPathForSyscall(
    workspace,
    path,
    "unlink",
    {
      requireLeaf: true,
    },
    deps
  )
  await fsUnlink(target)
}

async function safeRemoveDirectory(
  workspace: string,
  path: string,
  opts: { recursive?: boolean },
  deps: LocalEnvironmentDeps
): Promise<void> {
  const target = await scopedPathForSyscall(
    workspace,
    path,
    "rmdir",
    {
      requireLeaf: true,
      requireDirectory: true,
    },
    deps
  )
  if (relative(await realpath(workspace), target) === "") {
    throw new Error("Refusing to delete the workspace root.")
  }
  await rmLocalDirectory(target, opts.recursive === true)
}

async function rmLocalDirectory(
  path: string,
  recursive: boolean
): Promise<void> {
  const { rm, rmdir } = await import("fs/promises")
  if (recursive) await rm(path, { recursive: true })
  else await rmdir(path)
}

async function safeMkdir(
  workspace: string,
  path: string,
  deps: LocalEnvironmentDeps
): Promise<void> {
  const target = await scopedPathForSyscall(
    workspace,
    path,
    "mkdir",
    {
      allowMissingLeaf: true,
    },
    deps
  )
  await fsMkdir(target)
}

async function safeMkdirp(
  workspace: string,
  path: string,
  deps: LocalEnvironmentDeps
): Promise<void> {
  const lexicalRoot = resolve(workspace)
  const root = await realpath(workspace)
  const lexicalTarget = resolve(path)
  const target = isInside(lexicalRoot, lexicalTarget)
    ? join(root, relative(lexicalRoot, lexicalTarget))
    : lexicalTarget
  if (!isInside(root, target)) {
    throw new Error(
      `Path "${path}" is outside the workspace and is not allowed.`
    )
  }
  const rootStat = await lstat(root)
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error("Workspace root is not a real directory.")
  }

  const rel = relative(root, target)
  const parts = rel ? rel.split(/[\\/]+/).filter(Boolean) : []
  let current = root
  for (const part of parts) {
    current = join(current, part)
    try {
      const stat = await lstat(current)
      if (stat.isSymbolicLink()) {
        throw new Error(
          `Path "${path}" resolves through a symlink and is not allowed.`
        )
      }
      if (!stat.isDirectory()) {
        throw new Error(`Path "${path}" has a non-directory parent.`)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      await deps.beforeLocalFileSyscall?.("mkdir", current)
      const parent = await assertScopedLocalPath(
        workspace,
        join(current, ".."),
        {
          requireLeaf: true,
          requireDirectory: true,
        }
      )
      if (!isInside(parent, current)) {
        throw new Error(
          `Path "${path}" is outside the workspace and is not allowed.`
        )
      }
      await fsMkdir(current)
    }
  }
}

function absolutizeSearchPaths(
  result: SearchResult,
  root: string
): SearchResult {
  const absolute = (path: string) =>
    isAbsolute(path) ? path : resolve(root, path)
  return {
    ...result,
    matches: result.matches.map((match) => ({
      ...match,
      path: absolute(match.path),
    })),
    files: result.files.map(absolute),
    counts: result.counts.map((count) => ({
      ...count,
      path: absolute(count.path),
    })),
  }
}

class ChildProcessCommandHandle
  extends EventEmitter<{
    data: [CommandChunk]
    exit: [CommandExit]
  }>
  implements CommandSessionHandle
{
  private readonly stdoutDecoder = new StringDecoder("utf8")
  private readonly stderrDecoder = new StringDecoder("utf8")
  private closed = false
  private spawnError?: string

  constructor(
    private readonly child: ChildProcess,
    private readonly opts: { killGroup: boolean; signal?: AbortSignal }
  ) {
    super()
    child.stdout?.on("data", (chunk: Buffer) =>
      this.emitDecoded("stdout", chunk, this.stdoutDecoder)
    )
    child.stderr?.on("data", (chunk: Buffer) =>
      this.emitDecoded("stderr", chunk, this.stderrDecoder)
    )
    child.on("error", (err) => {
      this.spawnError = err.message
      this.emit("data", {
        stream: "stderr",
        data: Buffer.from(`Failed to start command: ${err.message}`),
      })
    })
    child.on("close", (exitCode, signal) => {
      this.closed = true
      this.flushDecoder("stdout", this.stdoutDecoder)
      this.flushDecoder("stderr", this.stderrDecoder)
      this.opts.signal?.removeEventListener("abort", this.onAbort)
      this.emit("exit", { exitCode, signal, ...(this.spawnError ? { spawnError: this.spawnError } : {}) })
    })
    if (opts.signal) {
      if (opts.signal.aborted) this.kill()
      else opts.signal.addEventListener("abort", this.onAbort, { once: true })
    }
  }

  onData(cb: (chunk: CommandChunk) => void): void {
    this.on("data", cb)
  }

  onExit(cb: (exit: CommandExit) => void): void {
    this.on("exit", cb)
  }

  write(data: string): void {
    if (!this.closed && this.child.stdin?.writable) this.child.stdin.write(data)
  }

  closeStdin(): void {
    if (!this.closed && this.child.stdin?.writable) this.child.stdin.end()
  }

  interrupt(): void {
    if (this.closed) return
    if (process.platform === "win32") {
      this.kill()
      return
    }
    try {
      if (this.opts.killGroup && this.child.pid) {
        process.kill(-this.child.pid, "SIGINT")
      } else {
        this.child.kill("SIGINT")
      }
    } catch {
      this.child.kill("SIGINT")
    }
  }

  kill(): void {
    if (this.closed) return
    if (this.opts.killGroup && this.child.pid) {
      if (process.platform === "win32") {
        spawn("taskkill", ["/pid", String(this.child.pid), "/T", "/F"], {
          stdio: "ignore",
        })
          .on("error", () => {
            if (!this.closed) this.child.kill("SIGKILL")
          })
          .on("close", (code) => {
            if (code !== 0 && !this.closed) this.child.kill("SIGKILL")
          })
        return
      }
      try {
        process.kill(-this.child.pid, "SIGKILL")
        return
      } catch {
        // Fall back to killing the direct child.
      }
    }
    try {
      this.child.kill("SIGKILL")
    } catch {
      // Already dead.
    }
  }

  private readonly onAbort = () => this.kill()

  private emitDecoded(
    stream: "stdout" | "stderr",
    chunk: Buffer,
    decoder: StringDecoder
  ): void {
    const decoded = decoder.write(chunk)
    if (decoded) this.emit("data", { stream, data: Buffer.from(decoded) })
  }

  private flushDecoder(
    stream: "stdout" | "stderr",
    decoder: StringDecoder
  ): void {
    const decoded = decoder.end()
    if (decoded) this.emit("data", { stream, data: Buffer.from(decoded) })
  }
}

class CleanupCommandHandle
  extends EventEmitter<{
    data: [CommandChunk]
    exit: [CommandExit]
  }>
  implements CommandSessionHandle
{
  constructor(
    private readonly inner: CommandSessionHandle,
    private readonly cleanupPath: string,
    private readonly cleanup: (
      path: string
    ) => Promise<CommandCleanupError | undefined>
  ) {
    super()
    inner.onData((chunk) => this.emit("data", chunk))
    inner.onExit((exit) => {
      void this.cleanup(this.cleanupPath).then((cleanupError) =>
        this.emit("exit", cleanupError ? { ...exit, cleanupError } : exit)
      )
    })
  }

  onData(cb: (chunk: CommandChunk) => void): void {
    this.on("data", cb)
  }

  onExit(cb: (exit: CommandExit) => void): void {
    this.on("exit", cb)
  }

  write(data: string): void {
    this.inner.write(data)
  }

  closeStdin(): void {
    this.inner.closeStdin()
  }

  interrupt(): void {
    this.inner.interrupt()
  }

  kill(): void {
    this.inner.kill()
  }
}

class PtyCommandHandle
  extends EventEmitter<{
    data: [CommandChunk]
    exit: [CommandExit]
  }>
  implements CommandSessionHandle
{
  private closed = false

  constructor(
    private readonly term: pty.IPty,
    private readonly signal?: AbortSignal
  ) {
    super()
    term.onData((data) =>
      this.emit("data", { stream: "pty", data: Buffer.from(data) })
    )
    term.onExit(({ exitCode, signal }) => {
      this.closed = true
      this.signal?.removeEventListener("abort", this.onAbort)
      this.emit("exit", {
        exitCode,
        signal: typeof signal === "string" ? signal : null,
      })
    })
    if (signal) {
      if (signal.aborted) this.kill()
      else signal.addEventListener("abort", this.onAbort, { once: true })
    }
  }

  onData(cb: (chunk: CommandChunk) => void): void {
    this.on("data", cb)
  }

  onExit(cb: (exit: CommandExit) => void): void {
    this.on("exit", cb)
  }

  write(data: string): void {
    if (!this.closed) this.term.write(data)
  }

  closeStdin(): void {
    if (!this.closed) this.term.write("\x04")
  }

  interrupt(): void {
    if (!this.closed) this.term.write("\x03")
  }

  kill(): void {
    if (this.closed) return
    try {
      this.term.kill()
    } catch {
      // Already dead.
    }
  }

  private readonly onAbort = () => this.kill()
}
