/**
 * shell-select 的 RPC 契约：服务端插件注册，TUI 插件（/shell 设置界面）调用。
 * 两端共用这一份定义，字段不会漂移。
 */
import { Rpc } from "@opencode/plugin/rpc"

const CandidateSchema = {
  type: "object",
  properties: {
    index: { type: "number" },
    name: { type: "string" },
    path: { type: "string" },
    isDefault: { type: "boolean" },
  },
  required: ["index", "name", "path", "isDefault"],
  additionalProperties: false,
} as const

const NamedSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    /** 真正传给 OpenCode 的值：名称（cmd / powershell …）或 bash 的绝对路径。 */
    path: { type: "string" },
    /** 给人看的解析结果（实际可执行文件路径或“未找到”）。 */
    detail: { type: "string" },
    available: { type: "boolean" },
    /** 一句话用途说明（显示给用户，也写进给 AI 的 profile 列表）。 */
    note: { type: "string" },
    /** #@shell 指令与 /shell 快捷参数可用的其它名字。 */
    aliases: { type: "array", items: { type: "string" } },
  },
  required: ["id", "name", "path", "detail", "available", "note", "aliases"],
  additionalProperties: false,
} as const

const StateSchema = {
  type: "object",
  properties: {
    platform: { type: "string" },
    mode: { type: "string" },
    index: { type: "number" },
    value: { type: "string" },
    /** 是否允许 AI 在命令首行用 #@shell <profile> 指定本次调用的 shell。 */
    ai: { type: "boolean" },
    candidates: { type: "array", items: CandidateSchema },
    named: { type: "array", items: NamedSchema },
    shellVar: { type: "string" },
    configFallbackRaw: { type: "string" },
    configFallback: { type: "string" },
    effective: { type: "string" },
    effectiveFrom: { type: "string" },
    effectiveLabel: { type: "string" },
    rules: { type: "number" },
    stateFile: { type: "string" },
  },
  required: [
    "platform",
    "mode",
    "index",
    "value",
    "ai",
    "candidates",
    "named",
    "shellVar",
    "configFallbackRaw",
    "configFallback",
    "effective",
    "effectiveFrom",
    "effectiveLabel",
    "rules",
    "stateFile",
  ],
  additionalProperties: false,
} as const

const ChooseResultSchema = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    message: { type: "string" },
    state: StateSchema,
  },
  required: ["ok", "message", "state"],
  additionalProperties: false,
} as const

export const ShellSelectRpc = Rpc.define({
  id: "shell-select",
  methods: {
    state: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: StateSchema,
    },
    choose: {
      input: {
        type: "object",
        properties: {
          /** default | auto | shell-var | path | name | toggle-ai */
          mode: { type: "string" },
          /** mode=auto 时的候选序号（从 0 开始） */
          index: { type: "number" },
          /** mode=path 时的路径；mode=name 时的 profile id / 别名；mode=toggle-ai 时的 "on" / "off" */
          value: { type: "string" },
        },
        required: ["mode"],
        additionalProperties: false,
      },
      output: ChooseResultSchema,
    },
  },
  // 契约要求显式给出 events（即使是空对象），否则加载器会报错。
  events: {},
})

export type ShellSelectMode = "default" | "auto" | "shell-var" | "path" | "name"

export interface ShellCandidate {
  index: number
  name: string
  path: string
  isDefault: boolean
}

export interface NamedShell {
  id: string
  name: string
  path: string
  detail: string
  available: boolean
  note: string
  aliases: string[]
}

export interface ShellSelectState {
  platform: string
  mode: string
  index: number
  value: string
  ai: boolean
  candidates: ShellCandidate[]
  named: NamedShell[]
  shellVar: string
  configFallbackRaw: string
  configFallback: string
  effective: string
  effectiveFrom: string
  effectiveLabel: string
  rules: number
  stateFile: string
}

export interface ShellChooseInput {
  mode: string
  index?: number
  value?: string
}

export interface ShellChooseResult {
  ok: boolean
  message: string
  state: ShellSelectState
}

export default ShellSelectRpc
