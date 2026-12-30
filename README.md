# anybash（opencode-shell-select）

![](./docs/1.jpg)

一个 OpenCode V2 插件：指定 **shell 工具**（模型执行命令用的那个工具）实际调用哪个 shell。
模型自己也可以选用合适的bash。它会向模型报告整机搜索到的所有bash。
> 实现：日常命令用niu bash，C++打包则换成msys2

仓库根目录只放这份 `README.md`；插件包本体在 `plugin/` 目录，包名仍是 `opencode-shell-select`。

## 安装

需要 OpenCode V2（在 2.6.7 / 2.7.0 上实测），无需安装任何 npm 依赖。

### 方式 A：从 GitHub 安装（推荐）

仓库地址：<https://github.com/zuoyexingchen-uw4r/ANYbash_in_opencode>

插件包在仓库的 `plugin/` 子目录，用 HTTPS 地址加 `::path:` 指定（已实测可用）：

```sh
opencode plugin add 'https://github.com/zuoyexingchen-uw4r/ANYbash_in_opencode.git#main::path:plugin'
```

> 等价的 `github:zuoyexingchen-uw4r/ANYbash_in_opencode#main::path:plugin` 简写也能用，但 OpenCode 会把它转成 SSH 方式克隆，
> 需要本机能用 SSH 访问 GitHub（`ssh -T git@github.com` 成功，22 或 443 端口可达）；不想配 SSH 就用上面的 HTTPS 写法。

`opencode plugin add` 会自动把插件写进全局 `~/.config/opencode/opencode.jsonc` 的 `plugins` 列表并安装。
不传 `options` 也能用（默认不覆盖 shell、AI 指定开启）；要自定义时，把 `plugins` 里自动加入的那一项改成
对象形式（`package` 保持条目原来的值，加上 `options`）：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "https://github.com/zuoyexingchen-uw4r/ANYbash_in_opencode.git#main::path:plugin",
      "options": {
        "shell": "git-bash"
      }
    }
  ]
}
```

> `opencode plugin add` 会按 `plugin/package.json` 的 `exports`（`.` / `./tui` / `./rpc`，相对 `plugin/` 解析）加载三部分：
> `index.ts`（服务端）、`tui.ts`（`/shell` 设置界面）、`rpc.ts`（两端共用的 RPC 契约）。
> 如果 `plugins` 里同时保留了本地目录那份 `./plugins/shell-select`，建议二选一，避免同一插件被加载两次。

### 方式 B：本地目录插件

把仓库 `plugin/` 下的 `index.ts`、`rpc.ts`、`tui.ts` 复制到 `~/.config/opencode/plugins/shell-select/`（或项目
`.opencode/plugins/shell-select/`），OpenCode 会自动发现并按根文件名加载三部分；再按上面的
`plugins` 对象形式写 `options`（`package` 填 `"./plugins/shell-select"` 这类相对配置文件的路径）。

> 注意：本地目录方式请**不要**保留 `package.json` 里的 `exports` 字段（方式 B 只复制三个 `.ts` 文件即可）——OpenCode 对本地目录按
> 根文件名 `index` / `tui` / `rpc` 识别部件，带 `exports` 时它会按包名解析模块，而本地目录没有
> 装进 `node_modules`，结果 `./tui` 加载不到（`/shell` 命令不出现）。`exports` 只服务于方式 A。

### 验证

- `opencode plugin list` 里应出现 `opencode-shell-select`（本地目录方式下是目录名 `shell-select`）
- `opencode api get /api/plugin` 里该插件的 `features` 应包含 `server`、`tui`、`rpc`
- 在 TUI 输入 `/shell` 应弹出设置界面（首次加载 TUI 插件可能需要重启 TUI 或执行 `opencode reload`）

- `/shell` 打开设置界面：可选自动探测候选、SHELL 环境变量、自定义路径、常用 shell（Git Bash / NiuBash / MSYS2 / cmd / PowerShell …），或恢复默认；
- **AI 可以按次指定 shell**：开启后，AI 在命令首行写 `#@shell msys2` 就能让这一条命令走 MSYS2，其余命令仍用日常 shell（如 NiuBash）；
- 也可以在 `opencode.jsonc` 里用 `options` 配置默认 shell、按命令匹配的规则、自定义 profile。

## 让 AI 指定 shell（`#@shell`）

开启“AI 指定”（默认开启）后，插件会把可用的 shell profile 列表追加到本次请求的 **shell 工具描述**里，告诉模型这条约定：

```text
#@shell msys2
make -j8
```

- 指令必须位于 `command` 的**第一行**，格式为 `#@shell <profile>`；插件在真正执行前把这一行去掉，再把 `event.shell` 换成该 profile 的可执行文件，其余命令原样执行。
- 也接受 `#@shell=msys2`、`#@shell: msys2`、`# shell: msys2`、`# shell-select msys2` 等写法（只认首行整行，`#!/bin/bash` 这类 shebang 不会命中）。
- 没有该行就用默认 shell；profile 名不存在或不可用时指令不生效，命令按原样交给默认 shell（在 bash 里它只是一行注释）。
- 模型在需要时才会切换（例如编译用 MSYS2）；日常命令不加指令，继续走 `/shell` 里选的默认 shell。
- 优先级：**rules（配置的按命令规则） > `#@shell` 指令 > `/shell` 界面选择 > `options.shell` > 不改写**。如果配置了匹配该命令的 rule，rule 胜出。

别名（`#@shell` 指令、`/shell` 快捷参数都能用）：`niubash`/`niu`/`niu-bash`、`msys2`/`msys`/`msys64`、`git-bash`/`gitbash`/`git`、`powershell`/`ps`、`pwsh`/`ps7`、`wsl`/`wsl-bash`。

> shell 的 PATH 继承自 OpenCode 服务端进程的环境变量，插件不会改写各 profile 的 PATH。
> 例如 `msys2` profile 用 `C:\msys64\usr\bin\bash.exe -c` 运行：本机 PATH 里本身有 `C:\msys64\ucrt64\bin` 与 `C:\msys64\usr\bin`，所以 `gcc`/`make` 解析到 MSYS2 的工具；`niubash` profile 下 `bash` 是 NiuBash 的，`gcc`/`make` 仍来自 PATH 里的 MSYS2。想让某个 profile 的工具完全优先，调整 Windows 的 PATH 顺序即可。

### 开关

`/shell` 界面里“AI 指定”分组有 `允许 AI 按命令指定 shell：开/关`，点一下即切换（弹窗会带着新状态重新打开）。关闭后：

- 当前请求的 shell 工具描述里不再追加 profile 列表；
- 命令行首的 `#@shell …` 会被忽略，统一用默认 shell。

快捷写法：`/shell ai on`、`/shell ai off`、`/shell ai`（切换）。开关保存在 `~/.config/opencode/shell-select.json` 的 `ai` 字段；没写过时取 `options.allowAI`（默认 `true`）。

## `/shell` 设置界面（TUI）

在提示框输入 `/shell` 回车，弹出选择框：

| 分组 | 选项 | 说明 |
| --- | --- | --- |
| 自动探测 | 自动探测 #1 / #2 / #3 … | 按 OpenCode 的自动探测顺序列出**实际存在**的候选。Windows 顺序为 `pwsh` → `powershell` → Git Bash → `cmd`；类 Unix 为 `$SHELL` → `bash` → `zsh` → `fish` → `sh`。第一个带“OpenCode 默认”标记。 |
| AI 指定 | 允许 AI 按命令指定 shell：开/关 | 见上一节。 |
| 其他来源 | 来自 SHELL 环境变量 | 使用服务端进程的 `$SHELL`。Windows 上通常未设置，此时该项显示为不可用。 |
| 其他来源 | 输入可执行文件路径… | 再弹出输入框，填写 shell 可执行文件完整路径；会校验“存在且是文件”。`cmd.exe` 的完整路径会被拒绝（应选“常用 shell → cmd”，否则 OpenCode 会传 `-c` 而不是 `/c`）。 |
| 常用 shell | Git Bash / NiuBash / MSYS2 / cmd / Windows PowerShell / pwsh / bash / WSL | 未找到的项显示为不可用；描述里有路径和用途说明。 |
| 恢复 | 恢复默认（不覆盖） | 清除界面选择，交回 `opencode.jsonc` 的 `options.shell` 或 OpenCode 自动探测。 |

当前生效的选项会高亮，搜索框占位文字显示“当前生效：…”。选择成功后右下角弹出 toast，下一次 shell 工具调用立即生效（所有窗口、所有项目共用）。

也支持带参数直接切换，不弹界面：

```text
/shell auto 2                          # 自动探测 #2
/shell msys2                           # 常用 shell / profile（niubash / msys2 / git-bash / cmd / powershell / pwsh / bash / wsl 及别名）
/shell default                         # 恢复默认（reset 亦可）
/shell shell-var                       # 来自 SHELL 环境变量（env 亦可）
/shell ai on                           # 开启 / 关闭 AI 指定（/shell ai off、/shell ai）
/shell C:\Program Files\Git\bin\bash.exe   # 自定义路径
```

界面选择保存在 `~/.config/opencode/shell-select.json`（`XDG_CONFIG_HOME` 存在时为 `$XDG_CONFIG_HOME/opencode/shell-select.json`），服务端钩子每次执行命令时读取，所以无需重启。

## `opencode.jsonc` 配置

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "./plugins/shell-select",
      "options": {
        "shell": "git-bash",
        "allowAI": true,
        "profiles": {
          "mybash": "C:\\tools\\bash\\bin\\bash.exe",
          "build": {
            "path": "C:\\msys64\\usr\\bin\\bash.exe",
            "name": "MSYS2 (build)",
            "note": "编译专用",
            "aliases": ["b"]
          }
        },
        "rules": [
          { "pattern": "\\.ps1\\b", "shell": "powershell", "flags": "i" },
          { "pattern": "^\\s*cmd(\\.exe)?\\b", "shell": "cmd", "flags": "i" }
        ]
      }
    }
  ]
}
```

> 相对路径相对于写这条配置的 `opencode.jsonc` 所在目录解析。全局配置里的
> `./plugins/shell-select` 就是 `~/.config/opencode/plugins/shell-select`。

| 选项 | 类型 | 说明 |
| --- | --- | --- |
| `shell` | `string` | 默认 shell（界面没选择时生效）。留空/不写时保持 OpenCode 的自动选择。 |
| `rules` | `array` | 按顺序匹配的规则，先命中先用；都不命中回退到 `#@shell` 指令 / 界面选择 / `shell`。 |
| `rules[].pattern` | `string` | 对完整命令字符串（去掉 `#@shell` 行之后）做匹配的正则表达式源码。 |
| `rules[].shell` | `string` | 命中后使用的 shell。 |
| `rules[].flags` | `string` | 可选正则 flags，默认 `""`；忽略大小写写 `"i"`。 |
| `profiles` | `object` | 追加或覆盖命名 shell profile。值可以是路径/命令名，或 `{ path, name?, note?, aliases? }`。同名的自动探测项会被覆盖。 |
| `allowAI` | `boolean` | AI 指定开关的默认值，默认 `true`；`/shell` 界面里的开关优先。 |

`shell` / `rules[].shell` 的取值：

- **shell 名称**：`cmd`、`powershell`、`pwsh`、`bash`、`zsh`、`sh`、`fish` 等；
- **别名 `git-bash`**：自动定位 Git 自带的 `bin\bash.exe`（Windows），找不到时忽略该设置并告警；
- **可执行文件绝对路径**：如 `/bin/zsh`、`C:\Program Files\Git\bin\bash.exe`。

### Windows 上的注意事项

- 直接写 `"bash"` 时 OpenCode 按 PATH 启动它。Windows 的 `System32\bash.exe`（WSL）通常排在 Git 前面，所以 `"bash"` 很可能实际跑的是 WSL 里的 bash。想用 **Git Bash** 请写 `"git-bash"`；NiuBash / MSYS2 用 profile（`/shell` 里选，或 `#@shell niubash` / `#@shell msys2`）。
- `"cmd"` 请写名称，不要写 `cmd.exe` 的完整路径：OpenCode 按文件名判断参数风格，写完整路径会错误地传 `-c` 而不是 `/c`。
- 写的 shell 如果启动时找不到，OpenCode 会静默回退到自动探测。

## 工作原理与文件

| 文件 | 作用 |
| --- | --- |
| `plugin/index.ts` | 服务端部分：注册 `ctx.shell.hook("create.before")`，解析 `#@shell` 指令并按“规则 → 指令 → 界面选择 → `options.shell`”改写 `event.command` / `event.shell`；探测自动候选与 profile；注册 `ctx.session.hook("context")` 把 profile 列表追加到 shell 工具描述；注册 RPC `shell-select`（`state` / `choose`）。 |
| `plugin/rpc.ts` | 服务端与 TUI 共用的 RPC 契约（`@opencode/plugin/rpc` 的 `Rpc.define`）。 |
| `plugin/tui.ts` | TUI 部分：用 `@opencode/plugin/tui` 的 `keymap.layer` 注册 `/shell`（同时出现在命令面板），用 `ui.dialog.select` / `ui.dialog.prompt` 画设置界面，用 `ui.toast` 反馈，通过 `client.rpc` 读写设置。 |

- OpenCode 在创建 shell 进程前触发 `shell` 域的 `create.before` 钩子（事件含 `command`、`cwd`、`timeout`、`shell`、`env`），插件改写其中的 `command`（去掉指令行）和 `shell` 后由 OpenCode 启动：`cmd` → `/c`，`powershell`/`pwsh` → `-NoLogo -NoProfile -NonInteractive -Command`，`zsh` → `+o nomatch -c`，其它 → `-c`。
- `#@shell` 只影响本条命令的 `event.shell`，不改默认选择；指令行在执行前被移除，因此权限提示里可能仍能看到原始首行，但实际执行和记录的 `command` 不含它。
- 配置里无效的正则或缺少字段的规则会被跳过并打印警告，不会导致插件加载失败；界面选择的非法值（路径不存在、shell 未安装、`SHELL` 未设置等）由 RPC 返回 `ok:false` 并用错误 toast 提示，原设置保持不变。
- 本地插件目录没有写 `package.json` 的 `exports`：OpenCode 对本地目录按根文件名 `index` / `tui` / `rpc` 识别各部分（写了 `exports` 时它会按包名解析，本地未安装的包会找不到 `./tui`）。`plugin/package.json` 里的 `exports` 只服务于方式 A 的包安装。

## 注意

- 插件覆盖的是**实际执行的 shell**；工具描述里“Commands run on Windows using …”这句话来自
  OpenCode 自身的 `shell` 配置，不随插件或 `/shell` 选择变化（本插件追加的 `## Shell profiles` 段落除外）。
- `/shell` 是 TUI 命令（`tui.ts`），需要 TUI 已加载本插件的 `./tui` 部分（`opencode api get /api/plugin` 里该插件应显示 `features: {server, tui, rpc}`）。
- 仅在 OpenCode V2.6.7 上实测过；V1 不适用。
- 修改 `opencode.jsonc` 后 OpenCode 会自动重载；改插件源码后执行 `opencode reload`（或 `opencode service restart`），TUI 会在下一次插件对账时加载新的 TUI 部分。
