/**
 * shell-select 的 TUI 部分：注册 `/shell` 命令，弹出设置界面。
 *
 * 界面选项：
 *   自动探测 #1 / #2 / …   —— OpenCode 自动探测顺序里的候选（只列实际存在的）
 *   AI 指定 开/关           —— 是否允许 AI 在命令首行用 `#@shell <名称>` 临时切换 shell
 *   来自 SHELL 环境变量      —— 使用服务端进程的 $SHELL
 *   输入可执行文件路径…      —— 手动填写完整路径（会校验存在且是文件）
 *   常用 shell              —— Git Bash / NiuBash / MSYS2 / cmd / Windows PowerShell / pwsh / bash / WSL …
 *   恢复默认（不覆盖）        —— 清除界面选择，交回 opencode.jsonc 配置或 OpenCode 自动探测
 *
 * 选择通过服务端 RPC `shell-select.choose` 写入 ~/.config/opencode/shell-select.json，
 * 服务端钩子每次执行命令时读取该文件，所以对所有窗口、所有项目立即生效。
 *
 * 也支持带参数的快捷写法：`/shell auto 2`、`/shell msys2`、`/shell git-bash`、`/shell default`、
 * `/shell ai on|off`、`/shell C:\Program Files\Git\bin\bash.exe`。
 */
import { Plugin } from "@opencode/plugin/tui"
import { ShellSelectRpc } from "./rpc.ts"
import type { NamedShell, ShellChooseInput, ShellChooseResult, ShellSelectState } from "./rpc.ts"

const RPC_TIMEOUT_MS = 8000

type ToastVariant = "info" | "success" | "warning" | "error"

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 按 id、名称或别名查 profile（不区分大小写）。 */
function findNamed(state: ShellSelectState, raw: string): NamedShell | undefined {
  const key = raw.trim().toLowerCase()
  if (!key) return undefined
  return state.named.find(
    (entry) =>
      entry.id.toLowerCase() === key ||
      entry.name.toLowerCase() === key ||
      entry.aliases.some((alias) => alias.toLowerCase() === key),
  )
}

/** 当前保存的选择对应到下拉列表里的哪个 value（用来高亮）。 */
function currentValue(state: ShellSelectState): string {
  if (state.mode === "auto") return `auto:${state.index}`
  if (state.mode === "shell-var") return "shell-var"
  if (state.mode === "path") return "path"
  if (state.mode === "name") return `name:${state.value}`
  return "default"
}

interface SelectOption {
  title: string
  value: string
  description?: string
  category?: string
  disabled?: boolean
}

/** 根据服务端状态拼出设置界面的选项列表。 */
function buildOptions(state: ShellSelectState): SelectOption[] {
  const options: SelectOption[] = []

  // 1. 自动探测候选
  if (state.candidates.length === 0) {
    options.push({
      title: "没有探测到可用的 shell",
      value: "noop",
      description: "请改用“输入可执行文件路径…”",
      category: "自动探测",
      disabled: true,
    })
  }
  for (const candidate of state.candidates) {
    options.push({
      title: `自动探测 #${candidate.index + 1} · ${candidate.name}${candidate.isDefault ? "（OpenCode 默认）" : ""}`,
      value: `auto:${candidate.index}`,
      description: candidate.path,
      category: "自动探测",
    })
  }

  // 2. AI 指定开关
  options.push({
    title: `允许 AI 按命令指定 shell：${state.ai ? "开" : "关"}`,
    value: "toggle-ai",
    description: state.ai
      ? "点击关闭。开启时 AI 可在命令首行写 #@shell <名称>（如 #@shell msys2）临时切换 shell"
      : "点击开启。关闭后 #@shell 指令被忽略，AI 只能用当前默认 shell",
    category: "AI 指定",
  })

  // 3. 其他来源
  options.push({
    title: "来自 SHELL 环境变量",
    value: "shell-var",
    description: state.shellVar ? `$SHELL = ${state.shellVar}` : "$SHELL 未设置（不可用）",
    category: "其他来源",
    disabled: !state.shellVar,
  })
  options.push({
    title: "输入可执行文件路径…",
    value: "path",
    description: "手动填写 shell 可执行文件的完整路径（会校验文件是否存在）",
    category: "其他来源",
  })

  // 4. 常用 shell / 命名 profile
  for (const entry of state.named) {
    const detail = entry.available ? entry.detail : `不可用：${entry.detail}`
    options.push({
      title: entry.name,
      value: `name:${entry.id}`,
      description: entry.note ? `${detail} · ${entry.note}` : detail,
      category: "常用 shell",
      disabled: !entry.available,
    })
  }

  // 5. 恢复默认
  options.push({
    title: "恢复默认（不覆盖）",
    value: "default",
    description: state.configFallbackRaw
      ? `交回 opencode.jsonc 配置：${state.configFallbackRaw}`
      : "交回 OpenCode 自动探测（插件不覆盖）",
    category: "恢复",
  })

  return options
}

export default Plugin.define({
  id: "shell-select.tui",
  setup(context) {
    const rpc = context.client.rpc(ShellSelectRpc) as any

    const toast = (message: string, variant: ToastVariant = "info", title = "Shell") => {
      context.ui.toast.show({ title, message, variant, duration: variant === "error" ? 6000 : 3500 })
    }

    const loadState = async (): Promise<ShellSelectState | undefined> => {
      try {
        return (await withTimeout(rpc.state({}), RPC_TIMEOUT_MS, "读取 Shell 设置")) as ShellSelectState
      } catch (error) {
        toast(`无法读取 Shell 设置：${errorText(error)}（服务端 shell-select 插件是否已加载？）`, "error")
        return undefined
      }
    }

    const apply = async (input: ShellChooseInput): Promise<ShellChooseResult | undefined> => {
      try {
        const result = (await withTimeout(rpc.choose(input), RPC_TIMEOUT_MS, "保存 Shell 设置")) as ShellChooseResult
        if (result?.ok) toast(result.message, "success", "Shell 已更新")
        else toast(result?.message ?? "未知错误", "error", "Shell 设置失败")
        return result
      } catch (error) {
        toast(`保存 Shell 设置失败：${errorText(error)}`, "error")
        return undefined
      }
    }

    const promptForPath = async (state: ShellSelectState | undefined) => {
      const value = await context.ui.dialog.prompt({
        title: "Shell 可执行文件路径",
        description: "填写完整路径，例如 C:\\Program Files\\Git\\bin\\bash.exe 或 /bin/zsh",
        placeholder: "C:\\Program Files\\Git\\bin\\bash.exe",
        value: state?.mode === "path" ? state.value : "",
      })
      if (value === undefined) return
      const path = value.trim()
      if (!path) {
        toast("已取消：路径为空", "warning")
        return
      }
      await apply({ mode: "path", value: path })
    }

    /** 打开设置界面；切换 AI 开关后会带着新状态重新打开。 */
    const openDialog = async () => {
      for (;;) {
        const state = await loadState()
        if (!state) return

        const picked = await context.ui.dialog.select<string>({
          title: "Shell 设置",
          placeholder: `当前生效：${state.effectiveLabel}`,
          options: buildOptions(state),
          current: currentValue(state),
        })
        if (picked === undefined) return
        if (picked === "noop") return

        if (picked === "toggle-ai") {
          const result = await apply({ mode: "toggle-ai", value: state.ai ? "off" : "on" })
          if (!result?.ok) return
          continue // 重新读取状态并展示更新后的开关与列表
        }
        if (picked === "path") return void (await promptForPath(state))
        if (picked === "default") return void (await apply({ mode: "default" }))
        if (picked === "shell-var") return void (await apply({ mode: "shell-var" }))
        if (picked.startsWith("auto:")) return void (await apply({ mode: "auto", index: Number(picked.slice(5)) }))
        if (picked.startsWith("name:")) return void (await apply({ mode: "name", value: picked.slice(5) }))
        return
      }
    }

    /** `/shell` 不带参数时弹出选择框；带参数时直接生效。 */
    const runCommand = async (raw?: string) => {
      const text = (raw ?? "").trim()
      if (!text) return openDialog()

      const lower = text.toLowerCase()
      if (lower === "default" || lower === "reset") return void (await apply({ mode: "default" }))
      if (lower === "shell-var" || lower === "env") return void (await apply({ mode: "shell-var" }))
      if (lower === "path") return void (await promptForPath(await loadState()))

      const auto = lower.match(/^auto[:\s-]?(\d+)$/)
      if (auto) return void (await apply({ mode: "auto", index: Number(auto[1]) - 1 }))

      const ai = lower.match(/^ai(?:\s+(on|off|true|false|1|0))?$/)
      if (ai) {
        const flag = ai[1]
        const value = flag === undefined ? undefined : ["on", "true", "1"].includes(flag) ? "on" : "off"
        return void (await apply(value ? { mode: "toggle-ai", value } : { mode: "toggle-ai" }))
      }

      const state = await loadState()
      if (!state) return

      const named = findNamed(state, text)
      if (named) return void (await apply({ mode: "name", value: named.id }))

      if (/[\\/]/.test(text) || /^[A-Za-z]:/.test(text) || /\.(exe|cmd|bat|sh|zsh|fish)$/i.test(text)) {
        return void (await apply({ mode: "path", value: text }))
      }

      toast(`无法识别的参数：${text}。用法：/shell [auto N | msys2 | niubash | git-bash | cmd | powershell | default | shell-var | ai on|off | <路径>]`, "error")
    }

    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "shell-select.open",
          title: "Shell 设置…",
          description: "选择 shell 工具调用的 shell，并开关 AI 按命令指定 shell",
          group: "Shell",
          palette: true,
          slash: { name: "shell", arguments: true },
          run: runCommand,
        },
      ],
    }))
  },
})
