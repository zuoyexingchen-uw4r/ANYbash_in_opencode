/**
 * shell-select — 指定 OpenCode 的 shell 工具调用哪个 shell，并允许 AI 按次指定。
 *
 * 服务端部分：
 *   1. 注册 `ctx.shell.hook("create.before")`，在每次 shell 命令真正启动前改写 `event.shell`；
 *   2. 注册 RPC `shell-select`，供 TUI 部分的 `/shell` 设置界面读取状态、切换 shell、开关 AI 指定；
 *   3. 注册 `ctx.session.hook("context")`，当 AI 指定开启时，把可用的 shell profile 列表追加到
 *      shell 工具描述里，教模型用首行指令 `#@shell <profile>` 临时切换 shell。
 *
 * 配置（opencode.jsonc）：
 *
 *   "plugins": [
 *     {
 *       "package": "./plugins/shell-select",
 *       "options": {
 *         "shell": "git-bash",
 *         "rules": [
 *           { "pattern": "\\.ps1\\b", "shell": "powershell", "flags": "i" },
 *           { "pattern": "^\\s*cmd(\\.exe)?\\b", "shell": "cmd", "flags": "i" }
 *         ],
 *         "profiles": {
 *           "mybash": "C:\\tools\\bash\\bin\\bash.exe"
 *         },
 *         "allowAI": true
 *       }
 *     }
 *   ]
 *
 * 优先级：rules（按命令匹配） > AI 指令 `#@shell <profile>` > /shell 界面保存的选择 > options.shell > 不改写。
 *
 * Windows 提示：直接写 "bash" 会按 PATH 查找，通常先命中 System32\bash.exe（WSL），而不是 Git Bash。
 * 想用 Git Bash 可以写别名 "git-bash"，插件会自动定位 Git 自带的 bin\bash.exe；也可以直接写完整路径。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"
import { ShellSelectRpc } from "./rpc.ts"
import type { NamedShell, ShellCandidate, ShellChooseInput, ShellChooseResult, ShellSelectState } from "./rpc.ts"

export interface ShellSelectRule {
  /** 与完整命令字符串匹配的正则表达式源码。 */
  pattern: string
  /** 命中后使用的 shell：名称（cmd / powershell / pwsh / bash …）、别名 "git-bash" 或绝对路径。 */
  shell: string
  /** 可选的正则 flags，默认 ""。 */
  flags?: string
}

export interface ShellProfileSpec {
  /** 可执行文件路径，或命令名（如 cmd / powershell）。 */
  path: string
  name?: string
  note?: string
  aliases?: string[]
}

export interface ShellSelectOptions {
  /** 默认使用的 shell；留空则未命中规则/指令的命令保持 OpenCode 的自动选择。 */
  shell?: string
  /** 按顺序匹配的规则，先命中的规则生效；都不命中时回退到 AI 指令 / 界面选择 / shell。 */
  rules?: ShellSelectRule[]
  /** 追加或覆盖命名 shell profile：值可以是路径/命令名，或 { path, name?, note?, aliases? }。 */
  profiles?: Record<string, string | ShellProfileSpec>
  /** AI 指定开关的默认值（默认 true）；/shell 界面里的开关优先。 */
  allowAI?: boolean
}

interface CompiledRule {
  regex: RegExp
  shell: string
}

interface Selection {
  /** default | auto | shell-var | path | name */
  mode: string
  index: number
  value: string
  /** AI 指定开关；undefined 表示跟随 options.allowAI（默认开）。 */
  ai?: boolean
}

const GIT_BASH_ALIASES = new Set(["git-bash", "gitbash", "git_bash"])
const DEFAULT_SELECTION: Selection = { mode: "default", index: -1, value: "" }
const SELECTION_MODES = new Set(["default", "auto", "shell-var", "path", "name"])

/**
 * AI 指令：命令首行形如 `#@shell msys2`（也接受 `# shell: msys2`、`#@shell=msys2`、`# shell-select msys2`）。
 * 只匹配首行整行，`#!/bin/bash` 这类 shebang 不会命中。
 */
const DIRECTIVE_RE = /^\s*#\s*@?shell(?:-select)?\s*[:=]?\s*([A-Za-z0-9_.+\-]+)[ \t]*(?:\r?\n|$)/

// ---------------------------------------------------------------------------
// 设置文件（/shell 界面写入，钩子每次读取，多 location 实例共享）
// ---------------------------------------------------------------------------

function configDirectory(): string {
  const xdg = process.env.XDG_CONFIG_HOME
  return xdg ? join(xdg, "opencode") : join(homedir(), ".config", "opencode")
}

const STATE_FILE = join(configDirectory(), "shell-select.json")

export function stateFile(): string {
  return STATE_FILE
}

function normalizeSelection(raw: unknown): Selection {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_SELECTION }
  const record = raw as Record<string, unknown>
  const mode = typeof record.mode === "string" && SELECTION_MODES.has(record.mode) ? record.mode : "default"
  const index = typeof record.index === "number" && Number.isInteger(record.index) && record.index >= 0 ? record.index : -1
  const value = typeof record.value === "string" ? record.value : ""
  const selection: Selection = { mode, index, value }
  if (typeof record.ai === "boolean") selection.ai = record.ai
  return selection
}

/** 读取界面保存的选择；文件不存在或损坏时视为“不覆盖”。 */
export function readSelection(): Selection {
  try {
    return normalizeSelection(JSON.parse(readFileSync(STATE_FILE, "utf8")))
  } catch {
    return { ...DEFAULT_SELECTION }
  }
}

function writeSelection(selection: Selection): void {
  mkdirSync(dirname(STATE_FILE), { recursive: true })
  writeFileSync(STATE_FILE, `${JSON.stringify(selection, null, 2)}\n`, "utf8")
}

// ---------------------------------------------------------------------------
// shell 探测
// ---------------------------------------------------------------------------

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** 在 PATH 里查找可执行文件（Windows 会用 PATHEXT 补全 .exe 等后缀）。 */
export function which(command: string): string | undefined {
  const cmd = command.trim()
  if (!cmd) return undefined
  if (cmd.includes("/") || cmd.includes("\\") || /^[A-Za-z]:/.test(cmd)) return existsSync(cmd) ? cmd : undefined

  const pathEnv = process.env.PATH ?? process.env.Path ?? ""
  const dirs = pathEnv.split(process.platform === "win32" ? ";" : ":")
  if (process.platform === "win32") {
    const exts = (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
    const hasExt = /\.[A-Za-z0-9]+$/.test(cmd)
    for (const raw of dirs) {
      const dir = raw.trim().replace(/^"|"$/g, "").replace(/[\\/]+$/, "")
      if (!dir) continue
      if (hasExt) {
        const direct = join(dir, cmd)
        if (isFile(direct)) return direct
        continue
      }
      for (const ext of exts) {
        const candidate = join(dir, cmd + ext)
        if (isFile(candidate)) return candidate
      }
    }
    return undefined
  }
  for (const raw of dirs) {
    const dir = raw.trim()
    if (!dir) continue
    const candidate = join(dir, cmd)
    try {
      const info = statSync(candidate)
      if (info.isFile() && (info.mode & 0o111) !== 0) return candidate
    } catch {
      // 继续找下一个目录
    }
  }
  return undefined
}

/** 在 Windows 上定位 Git 自带的 bash.exe（Git Bash），找不到返回 undefined。 */
export function findGitBash(): string | undefined {
  if (process.platform !== "win32") return undefined

  const candidates: string[] = []
  const pathEnv = process.env.PATH ?? process.env.Path ?? ""
  for (const raw of pathEnv.split(";")) {
    const dir = raw.trim().replace(/[\\/]+$/, "")
    if (!dir) continue
    // 形如 ...\Git\cmd、...\Git\bin、...\Git\mingw64\bin、...\Git\usr\bin
    const match = dir.match(/^(.*[\\/]Git)[\\/](?:cmd|bin|mingw64[\\/]bin|usr[\\/]bin)$/i)
    if (match) candidates.push(join(match[1], "bin", "bash.exe"))
  }
  candidates.push(
    join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "bin", "bash.exe"),
    join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Git", "bin", "bash.exe"),
    join(process.env.LOCALAPPDATA ?? "", "Programs", "Git", "bin", "bash.exe"),
  )

  return candidates.find((candidate) => candidate && isFile(candidate))
}

function subdirectories(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
  } catch {
    return []
  }
}

/** 定位 NiuBash 便携环境里的 bash：~/.dsh/embedded-niubash/<版本>/<发行目录>/winuxcmd/usr/bin/bash.exe */
export function findNiuBash(): string | undefined {
  if (process.platform !== "win32") return undefined
  const base = join(homedir(), ".dsh", "embedded-niubash")
  for (const version of subdirectories(base)) {
    const versionDir = join(base, version)
    const roots = [versionDir, ...subdirectories(versionDir).map((name) => join(versionDir, name))]
    for (const root of roots) {
      for (const rel of [
        ["winuxcmd", "usr", "bin", "bash.exe"],
        ["winuxcmd", "bin", "bash.exe"],
      ]) {
        const candidate = join(root, ...rel)
        if (isFile(candidate)) return candidate
      }
    }
  }
  return undefined
}

/** 定位 MSYS2 的 bash（C:\msys64\usr\bin\bash.exe，或 %MSYS2_ROOT% 下的）。 */
export function findMsys2Bash(): string | undefined {
  if (process.platform !== "win32") return undefined
  const roots = [
    process.env.MSYS2_ROOT,
    "C:\\msys64",
    "C:\\msys2",
    process.env.SystemDrive ? `${process.env.SystemDrive}\\msys64` : undefined,
  ]
  for (const root of roots) {
    if (!root) continue
    for (const rel of [
      ["usr", "bin", "bash.exe"],
      ["ucrt64", "bin", "bash.exe"],
      ["mingw64", "bin", "bash.exe"],
    ]) {
      const candidate = join(root, ...rel)
      if (isFile(candidate)) return candidate
    }
  }
  return undefined
}

/** 解析 shell 取值：别名 "git-bash" 转成 Git Bash 的绝对路径，其余原样返回。 */
export function resolveShell(value: string, warn: (message: string) => void = console.warn): string | undefined {
  if (!GIT_BASH_ALIASES.has(value.toLowerCase())) return value
  const found = findGitBash()
  if (!found) {
    warn(`[shell-select] 找不到 Git Bash（git-bash 别名不可用），已忽略该 shell 设置`)
    return undefined
  }
  return found
}

function uniqueCandidates(raw: { name: string; path?: string }[], platform: string): ShellCandidate[] {
  const seen = new Set<string>()
  const out: ShellCandidate[] = []
  for (const item of raw) {
    const path = (item.path ?? "").trim()
    if (!path) continue
    const key = platform === "win32" ? path.toLowerCase() : path
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ index: out.length, name: item.name, path, isDefault: out.length === 0 })
  }
  return out
}

/**
 * 自动探测候选列表，顺序尽量与 OpenCode 内置的自动探测一致：
 * Windows 为 pwsh → powershell → Git Bash → cmd（只保留实际存在的）。
 */
export function detectCandidates(platform: string = process.platform): ShellCandidate[] {
  if (platform === "win32") {
    return uniqueCandidates(
      [
        { name: "PowerShell 7 (pwsh)", path: which("pwsh") },
        { name: "Windows PowerShell", path: which("powershell") },
        { name: "Git Bash", path: findGitBash() },
        // cmd 必须传名称：OpenCode 按文件名决定参数风格，完整 cmd.exe 路径会被错误地传 -c 而不是 /c。
        { name: "cmd", path: (process.env.COMSPEC ?? "").trim() || which("cmd") ? "cmd" : undefined },
      ],
      platform,
    )
  }
  return uniqueCandidates(
    [
      { name: "SHELL 环境变量", path: (process.env.SHELL ?? "").trim() || undefined },
      { name: "bash", path: which("bash") },
      { name: "zsh", path: which("zsh") },
      { name: "fish", path: which("fish") },
      { name: "sh", path: which("sh") },
    ],
    platform,
  )
}

function makeProfile(entry: Omit<NamedShell, "aliases"> & { aliases?: string[] }): NamedShell {
  return { ...entry, aliases: entry.aliases ?? [] }
}

/**
 * 命名 shell profile：/shell 里“常用 shell”分组的内容，也是 AI 可用 `#@shell <名称>` 选择的列表。
 * path 是真正传给 OpenCode 的值，detail 是给人看的解析结果，note 是给人和 AI 看的用途说明。
 */
export function detectNamed(platform: string = process.platform, profiles?: ShellSelectOptions["profiles"]): NamedShell[] {
  let list: NamedShell[]
  if (platform === "win32") {
    const comspec = (process.env.COMSPEC ?? "").trim() || which("cmd")
    const gitBash = findGitBash()
    const niuBash = findNiuBash()
    const msys2 = findMsys2Bash()
    const wsl = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "bash.exe")
    const powershell = which("powershell")
    const pwsh = which("pwsh")
    const bash = which("bash")
    list = [
      makeProfile({
        id: "git-bash",
        name: "Git Bash",
        path: gitBash ?? "",
        detail: gitBash ?? "未找到 Git Bash",
        available: !!gitBash,
        note: "Git for Windows 自带的 bash",
        aliases: ["gitbash", "git"],
      }),
      makeProfile({
        id: "niubash",
        name: "NiuBash",
        path: niuBash ?? "",
        detail: niuBash ?? "未找到 NiuBash（~/.dsh/embedded-niubash）",
        available: !!niuBash,
        note: "NiuBash 便携环境里的 bash，适合日常命令",
        aliases: ["niu", "niu-bash", "niu_bash", "niu.sh"],
      }),
      makeProfile({
        id: "msys2",
        name: "MSYS2",
        path: msys2 ?? "",
        detail: msys2 ?? "未找到 MSYS2（C:\\msys64）",
        available: !!msys2,
        note: "MSYS2 的 bash，适合用 MSYS2 工具链编译",
        aliases: ["msys", "msys64"],
      }),
      makeProfile({
        id: "cmd",
        name: "cmd",
        path: "cmd",
        detail: comspec ?? "未找到 cmd",
        available: !!comspec,
        note: "Windows 命令提示符 cmd.exe",
        aliases: [],
      }),
      makeProfile({
        id: "powershell",
        name: "Windows PowerShell",
        path: "powershell",
        detail: powershell ?? "未找到 powershell",
        available: !!powershell,
        note: "Windows PowerShell 5.1",
        aliases: ["ps", "windows-powershell"],
      }),
      makeProfile({
        id: "pwsh",
        name: "PowerShell 7 (pwsh)",
        path: "pwsh",
        detail: pwsh ?? "未安装（PATH 中找不到 pwsh）",
        available: !!pwsh,
        note: "PowerShell 7",
        aliases: ["ps7", "powershell7"],
      }),
      makeProfile({
        id: "bash",
        name: "bash（PATH 中的第一个，可能是 WSL 或 NiuBash）",
        path: "bash",
        detail: bash ?? "未找到 bash",
        available: !!bash,
        note: "PATH 里的第一个 bash（可能是 WSL 或 NiuBash）",
        aliases: [],
      }),
      makeProfile({
        id: "wsl",
        name: "WSL bash",
        path: isFile(wsl) ? wsl : "",
        detail: isFile(wsl) ? wsl : "未找到 WSL bash",
        available: isFile(wsl),
        note: "WSL 里的 bash（System32\\bash.exe）",
        aliases: ["wsl-bash"],
      }),
    ]
  } else {
    list = ["bash", "zsh", "sh", "fish", "pwsh"].map((id) => {
      const found = which(id)
      return makeProfile({
        id,
        name: id,
        path: id,
        detail: found ?? "未找到",
        available: !!found,
        note: `PATH 中的 ${id}`,
      })
    })
  }

  // 用户自定义 / 覆盖 profile
  if (profiles && typeof profiles === "object") {
    for (const [rawId, rawValue] of Object.entries(profiles)) {
      const id = rawId.trim()
      if (!id) continue
      const spec: ShellProfileSpec | undefined =
        typeof rawValue === "string"
          ? { path: rawValue }
          : rawValue && typeof rawValue === "object" && typeof (rawValue as ShellProfileSpec).path === "string"
            ? (rawValue as ShellProfileSpec)
            : undefined
      const value = spec?.path?.trim() ?? ""
      if (!spec || !value) continue
      const existing = list.find((entry) => entry.id.toLowerCase() === id.toLowerCase())
      const looksLikePath = value.includes("/") || value.includes("\\") || /^[A-Za-z]:/.test(value)
      const resolved = looksLikePath ? value : (resolveShell(value) ?? value)
      const available = looksLikePath ? existsSync(resolved) && isFile(resolved) : !!which(resolved)
      const detail = looksLikePath ? (available ? resolved : `路径不存在：${resolved}`) : (which(resolved) ?? `未找到：${resolved}`)
      const entry = makeProfile({
        id,
        name: spec.name ?? existing?.name ?? id,
        path: looksLikePath ? resolved : resolved,
        detail,
        available,
        note: spec.note ?? existing?.note ?? "自定义 shell",
        aliases: Array.isArray(spec.aliases) ? spec.aliases.filter((a) => typeof a === "string") : (existing?.aliases ?? []),
      })
      if (existing) list[list.indexOf(existing)] = entry
      else list.push(entry)
    }
  }

  // 去重：同一个可执行文件只保留第一个可用条目（cmd 这类名称条目 path 相同也不重复）
  return list
}

function shellVar(): string {
  return (process.env.SHELL ?? "").trim()
}

// ---------------------------------------------------------------------------
// 选择解析
// ---------------------------------------------------------------------------

/** 按 id、名称或别名查找 profile（不区分大小写；"cmd.exe" 也能匹配到 cmd）。 */
export function resolveProfile(name: string, named: NamedShell[]): NamedShell | undefined {
  const key = name.trim().toLowerCase()
  if (!key) return undefined
  const loose = key.replace(/\.exe$/, "")
  return named.find(
    (entry) =>
      entry.id.toLowerCase() === key ||
      entry.id.toLowerCase() === loose ||
      entry.name.toLowerCase() === key ||
      entry.aliases.some((alias) => {
        const value = alias.toLowerCase()
        return value === key || value === loose
      }),
  )
}

/** 解析命令首行的 `#@shell <profile>` 指令；返回 profile 名与去掉指令行后的命令。 */
export function parseDirective(command: string): { name: string; rest: string } | undefined {
  if (typeof command !== "string") return undefined
  const match = DIRECTIVE_RE.exec(command)
  if (!match) return undefined
  return { name: match[1], rest: command.slice(match[0].length) }
}

/** 把界面保存的选择解析成真正传给 event.shell 的值；无法解析时返回 undefined（回退到配置/默认）。 */
export function selectionShell(selection: Selection, candidates: ShellCandidate[], named: NamedShell[]): string | undefined {
  if (selection.mode === "auto") return candidates[selection.index]?.path
  if (selection.mode === "shell-var") return shellVar() || undefined
  if (selection.mode === "path") return selection.value.trim() || undefined
  if (selection.mode === "name") {
    const entry = resolveProfile(selection.value, named)
    return entry && entry.available ? entry.path : undefined
  }
  return undefined
}

function describeSelection(selection: Selection, candidates: ShellCandidate[], named: NamedShell[]): string {
  if (selection.mode === "auto") {
    const entry = candidates[selection.index]
    return entry ? `自动探测 #${entry.index + 1} · ${entry.name}（${entry.path}）` : "自动探测（候选已失效）"
  }
  if (selection.mode === "shell-var") return `SHELL 环境变量（${shellVar() || "未设置"}）`
  if (selection.mode === "path") return `自定义路径（${selection.value}）`
  if (selection.mode === "name") {
    const entry = resolveProfile(selection.value, named)
    return entry ? `${entry.name}（${entry.detail}）` : `常用 shell（${selection.value}）`
  }
  return "默认"
}

/** 给 AI 看的 profile 说明；追加到 shell 工具描述末尾。 */
export function aiInstructionText(named: NamedShell[], defaultLabel: string): string {
  const usable = named.filter((entry) => entry.available)
  if (usable.length === 0) return ""
  const lines = usable.map((entry) => `- ${entry.id}: ${entry.name}${entry.note ? ` - ${entry.note}` : ""}`)
  return [
    "## Shell profiles",
    `Default shell: ${defaultLabel}.`,
    "This tool can run a command in another shell profile. Available profiles:",
    ...lines,
    'To use one, make the FIRST line of `command` exactly `#@shell <profile-id>` followed by a newline, then the command itself. That first line is consumed before execution. Example: "#@shell msys2\\nmake -j8". Without it the default shell is used. Use a profile when the task benefits from it (for example compiling with MSYS2); do not add the directive otherwise.',
  ].join("\n")
}

// ---------------------------------------------------------------------------
// 规则
// ---------------------------------------------------------------------------

/** 把配置里的规则编译成 RegExp，跳过无效项而不是让整个插件加载失败。 */
export function compileRules(rules: unknown, warn: (message: string) => void = console.warn): CompiledRule[] {
  if (!Array.isArray(rules)) return []
  const compiled: CompiledRule[] = []
  for (const [index, raw] of rules.entries()) {
    if (!raw || typeof raw !== "object") continue
    const rule = raw as Partial<ShellSelectRule>
    const rawShell = typeof rule.shell === "string" ? rule.shell.trim() : ""
    if (typeof rule.pattern !== "string" || !rule.pattern || !rawShell) {
      warn(`[shell-select] 忽略 rules[${index}]：需要非空的 pattern 和 shell`)
      continue
    }
    let regex: RegExp
    try {
      regex = new RegExp(rule.pattern, rule.flags ?? "")
    } catch (error) {
      warn(`[shell-select] 忽略 rules[${index}]：无效的正则 ${JSON.stringify(rule.pattern)}（${error}）`)
      continue
    }
    const shell = resolveShell(rawShell, warn)
    if (!shell) continue
    compiled.push({ regex, shell })
  }
  return compiled
}

/** 选出某条命令应使用的 shell；返回 undefined 表示不改写、沿用 OpenCode 的选择。 */
export function pickShell(command: string, rules: CompiledRule[], fallback: string): string | undefined {
  for (const rule of rules) {
    if (rule.regex.test(command)) return rule.shell
  }
  return fallback || undefined
}

// ---------------------------------------------------------------------------
// RPC 实现
// ---------------------------------------------------------------------------

/** 输出走一遍 JSON：RPC 的输出校验是严格的，undefined 字段会被当成不合法。 */
function wire<T>(value: T): T {
  return JSON.parse(JSON.stringify(value))
}

function validatePath(value: string): string | undefined {
  if (!value) return "路径不能为空"
  if (!existsSync(value)) return `路径不存在：${value}`
  let info
  try {
    info = statSync(value)
  } catch {
    return `无法读取路径：${value}`
  }
  if (!info.isFile()) return `不是可执行文件：${value}`
  if (process.platform === "win32" && basename(value).toLowerCase() === "cmd.exe") {
    return "cmd 请使用名称（常用 shell → cmd）；完整 cmd.exe 路径会以 -c 而不是 /c 启动"
  }
  return undefined
}

export default {
  id: "shell-select",
  async setup(ctx: any) {
    const options: ShellSelectOptions = ctx?.options ?? {}
    const rawFallback = typeof options.shell === "string" ? options.shell.trim() : ""
    const fallback = rawFallback ? (resolveShell(rawFallback) ?? "") : ""
    const rules = compileRules(options.rules)
    const candidates = detectCandidates()
    const named = detectNamed(process.platform, options.profiles)

    const aiEnabled = (): boolean => {
      const selection = readSelection()
      return typeof selection.ai === "boolean" ? selection.ai : options.allowAI !== false
    }

    /** 未命中规则/AI 指令时使用的 shell：界面选择 > opencode.jsonc 的 options.shell > 不改写。 */
    const defaultShell = (): string => {
      const selection = readSelection()
      return selectionShell(selection, candidates, named) ?? fallback
    }

    const buildState = (): ShellSelectState => {
      const selection = readSelection()
      const fromSelection = selectionShell(selection, candidates, named)
      const effective = fromSelection ?? fallback
      const effectiveFrom = fromSelection ? "selection" : fallback ? "config" : "auto"
      const effectiveLabel = fromSelection
        ? describeSelection(selection, candidates, named)
        : fallback
          ? `opencode.jsonc 配置：${rawFallback}（${fallback}）`
          : "OpenCode 自动探测（插件不覆盖）"
      return {
        platform: process.platform,
        mode: selection.mode,
        index: selection.index,
        value: selection.value,
        ai: aiEnabled(),
        candidates,
        named,
        shellVar: shellVar(),
        configFallbackRaw: rawFallback,
        configFallback: fallback,
        effective,
        effectiveFrom,
        effectiveLabel,
        rules: rules.length,
        stateFile: STATE_FILE,
      }
    }

    const handleChoose = (input: ShellChooseInput): ShellChooseResult => {
      const mode = typeof input?.mode === "string" ? input.mode : ""
      const current = readSelection()
      let next: Selection | undefined
      let ok = true
      let message = ""

      if (mode === "default") {
        next = { ...DEFAULT_SELECTION }
        message = `已恢复默认：${fallback ? `opencode.jsonc 配置 ${rawFallback}（${fallback}）` : "OpenCode 自动探测"}`
      } else if (mode === "auto") {
        const index = typeof input.index === "number" && Number.isFinite(input.index) ? Math.trunc(input.index) : -1
        const entry = candidates[index]
        if (!entry) {
          ok = false
          message = `无效的自动探测序号：${input.index}`
        } else {
          next = { mode: "auto", index, value: "" }
          message = `已切换到 自动探测 #${entry.index + 1} · ${entry.name}（${entry.path}）`
        }
      } else if (mode === "shell-var") {
        const value = shellVar()
        if (!value) {
          ok = false
          message = "SHELL 环境变量未设置，无法使用该选项"
        } else {
          next = { mode: "shell-var", index: -1, value: "" }
          message = `已切换到 SHELL 环境变量：${value}`
        }
      } else if (mode === "path") {
        const value = typeof input.value === "string" ? input.value.trim().replace(/^["']|["']$/g, "") : ""
        const problem = validatePath(value)
        if (problem) {
          ok = false
          message = problem
        } else {
          next = { mode: "path", index: -1, value }
          message = `已切换到自定义路径：${value}`
        }
      } else if (mode === "name") {
        const entry = resolveProfile(typeof input.value === "string" ? input.value : "", named)
        if (!entry || !entry.available) {
          ok = false
          message = `未找到可用的 shell：${input.value || "（空）"}`
        } else {
          next = { mode: "name", index: -1, value: entry.id }
          message = `已切换到 ${entry.name}（${entry.detail}）`
        }
      } else if (mode === "toggle-ai") {
        const value = typeof input.value === "string" ? input.value.trim().toLowerCase() : ""
        const desired = value === "on" || value === "true" ? true : value === "off" || value === "false" ? false : !aiEnabled()
        next = { mode: current.mode, index: current.index, value: current.value, ai: desired }
        const usable = named.filter((entry) => entry.available).map((entry) => entry.id)
        message = desired
          ? `已开启 AI 指定 shell：AI 可在命令首行写 #@shell <名称> 临时切换（${usable.join(" / ")}）`
          : "已关闭 AI 指定 shell：#@shell 指令会被忽略，统一使用默认 shell"
      } else {
        ok = false
        message = `未知的模式：${mode || "（空）"}`
      }

      if (ok && next) {
        if (mode !== "toggle-ai" && typeof current.ai === "boolean") next.ai = current.ai
        try {
          writeSelection(next)
        } catch (error) {
          ok = false
          message = `写入设置文件失败：${error instanceof Error ? error.message : String(error)}`
        }
      }
      return wire({ ok, message, state: buildState() })
    }

    const registration = await ctx.shell.hook("create.before", (event: any) => {
      let command: string = typeof event.command === "string" ? event.command : ""
      let directiveShell: string | undefined

      // AI 指定：命令首行 `#@shell <profile>`（仅在开关开启且 profile 可用时生效）
      if (aiEnabled()) {
        const directive = parseDirective(command)
        if (directive) {
          const profile = resolveProfile(directive.name, named)
          if (profile && profile.available) {
            directiveShell = profile.path
            command = directive.rest
            event.command = command
          }
        }
      }

      const shell = pickShell(command, rules, directiveShell ?? defaultShell())
      if (shell) event.shell = shell
    })

    // 把可用 profile 列表写进本次请求的 shell 工具描述里，教模型用 #@shell 指令
    let sessionRegistration: { dispose?: () => Promise<void> | void } | undefined
    try {
      sessionRegistration = await ctx.session.hook("context", (event: any) => {
        if (!aiEnabled()) return
        const text = aiInstructionText(named, describeEffectiveLabel(readSelection(), candidates, named, fallback, rawFallback))
        if (!text) return
        const shellTool = event?.tools?.shell
        if (shellTool && typeof shellTool.description === "string") {
          shellTool.description = `${shellTool.description}\n\n${text}`
        } else if (Array.isArray(event?.system)) {
          event.system.push({ type: "text", text })
        }
      })
    } catch (error) {
      console.warn(`[shell-select] 注册 context 钩子失败，AI 将不知道 #@shell 指令：${error instanceof Error ? error.message : String(error)}`)
    }

    let rpcRegistration: { dispose?: () => Promise<void> | void } | undefined
    try {
      rpcRegistration = await ctx.rpc.register(ShellSelectRpc, {
        state: async () => wire(buildState()),
        choose: async (input: any) => handleChoose(input ?? {}),
      })
    } catch (error) {
      console.warn(`[shell-select] 注册 RPC 失败，/shell 设置界面将不可用：${error instanceof Error ? error.message : String(error)}`)
    }

    return () => {
      registration?.dispose?.()
      sessionRegistration?.dispose?.()
      rpcRegistration?.dispose?.()
    }
  },
}

function describeEffectiveLabel(
  selection: Selection,
  candidates: ShellCandidate[],
  named: NamedShell[],
  fallback: string,
  rawFallback: string,
): string {
  const fromSelection = selectionShell(selection, candidates, named)
  if (fromSelection) return describeSelection(selection, candidates, named)
  if (fallback) return `${rawFallback}（${fallback}）`
  return "OpenCode 自动探测"
}
