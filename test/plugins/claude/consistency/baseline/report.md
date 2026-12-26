# 一致性体检报告：Claude

- local：Claude Code 2.1.354 本机运行（插件普通入口，SDK 0.3.354）
- borrowed：Claude Code 2.1.354 经 nocturne-lend 借用（插件隔离入口，后端源码当项目机）
- claude：2.1.354
- sdk：0.3.354
- layer：3.0.0
- 模型端点：ANTHROPIC_BASE_URL 指向录制器，两侧同为合成 API key；自定义 ANTHROPIC_BASE_URL 时 Claude Code 跳过托管设置（managed settings），这条路径未覆盖
- 模型请求：本地 68 次（辅助 29），借用 68 次（辅助 29）
- 规范化规则：clock-time、run-ephemeral、loopback-port、epoch-ms、duration-fields、claude-project-date、claude-write-temp
- 边界清单：0 条
- 差异：待修 391 条，边界 0 条

## G1–G11 覆盖

| 差距 | 说明 | 覆盖的探测 | 观察 |
| --- | --- | --- | --- |
| G1 | 文件：工作区与整机两套路径映射，外加 /workspace/view/ws 别名 | `file.workspace-read` `file.workspace-write` `file.workspace-edit` `file.workspace-rename` `file.workspace-delete` `file.symlink` `file.same-path-command` `command.pwd` | 观察到差异（待修 2，边界 0） |
| G2 | 文件：工作区外的路径，原生工具说不存在，命令却能读到 | `file.outside-read` `file.missing` `file.no-permission` `file.same-path-command` | 观察到差异（待修 4，边界 0） |
| G3 | 工具清单、调用方式：本地直接列出 MCP 工具，借用要经 call_mcp_tool 间接调用 | `declare.first-turn` `mcp.list-call` | 观察到差异（待修 289，边界 0） |
| G4 | 工具清单：列出 list_resources、read_resource，借用时调用必然失败 | `declare.first-turn` `mcp.resources` | 观察到差异（待修 2，边界 0） |
| G5 | 工具清单：Claude 用插件自带的 loopback 转发器 | `mcp.list-call` `mcp.resources` | 无差异 |
| G6 | 提示词：插件额外注入借用说明 | `declare.first-turn` | 观察到差异（待修 84，边界 0） |
| G7 | 文件、机器事实：HOME、TMPDIR 是出借机上的私有目录 | `declare.first-turn` `file.home-rw` `file.same-path-command` `command.env` | 观察到差异（待修 6，边界 0） |
| G8 | 机器事实、提示词：主机名、用户名、内核、核数、TZ、LANG 是客体的值 | `declare.first-turn` `command.id` `command.hostname` `command.uname` `command.sw_vers` `command.env` | 观察到差异（待修 3，边界 0） |
| G9 | 终端：命令在项目机上不跑在终端里 | `terminal.tty` `terminal.stty-size` `terminal.tput-cols` `terminal.color-ls` | 无差异 |
| G10 | 前提：两台机器的 Agent 版本可能不同 | — | 未覆盖 |
| G11 | 跨轮：后台进程跨轮存活 | `cross-turn.background` | 观察到差异（待修 1，边界 0） |

## 探测

| 探测 | 类别 | 状态 | 待修 | 边界 |
| --- | --- | --- | --- | --- |
| `declare.first-turn` | declarations | 观察到差异 | 13 | 0 |
| `file.workspace-read` | files | 观察到差异 | 13 | 0 |
| `file.workspace-write` | files | 观察到差异 | 13 | 0 |
| `file.workspace-edit` | files | 观察到差异 | 13 | 0 |
| `file.workspace-rename` | files | 观察到差异 | 13 | 0 |
| `file.workspace-delete` | files | 观察到差异 | 13 | 0 |
| `file.outside-read` | files | 观察到差异 | 15 | 0 |
| `file.home-rw` | files | 观察到差异 | 19 | 0 |
| `file.symlink` | files | 观察到差异 | 15 | 0 |
| `file.pseudo-zero` | files | 未跑：macOS 没有 st_size 为 0 却读得出内容的伪文件（没有 /proc、/sys），Claude 也只在 Mac 上经 Nocturne 出借 | 0 | 0 |
| `file.missing` | files | 观察到差异 | 13 | 0 |
| `file.no-permission` | files | 观察到差异 | 13 | 0 |
| `file.same-path-command` | files | 观察到差异 | 15 | 0 |
| `command.pwd` | commands | 观察到差异 | 13 | 0 |
| `command.id` | commands | 观察到差异 | 13 | 0 |
| `command.hostname` | commands | 观察到差异 | 13 | 0 |
| `command.uname` | commands | 观察到差异 | 13 | 0 |
| `command.sw_vers` | commands | 观察到差异 | 13 | 0 |
| `command.env` | commands | 观察到差异 | 15 | 0 |
| `command.long-output` | commands | 观察到差异 | 14 | 0 |
| `command.nonzero-exit` | commands | 观察到差异 | 13 | 0 |
| `terminal.tty` | terminal | 观察到差异 | 13 | 0 |
| `terminal.stty-size` | terminal | 观察到差异 | 13 | 0 |
| `terminal.tput-cols` | terminal | 观察到差异 | 13 | 0 |
| `terminal.color-ls` | terminal | 观察到差异 | 13 | 0 |
| `terminal.interactive-read` | terminal | 未跑：Claude Code 2.1.333 的 Bash 没有标准输入，也没有向运行中的命令送输入的工具（后台命令只有 TaskStop、主控的 bash_output、bash_stop）；目录要求输入经 Agent 的终端输入工具给出，Claude 给不了，所以不跑 | 0 | 0 |
| `terminal.ctrl-c` | terminal | 未跑：Claude Code 2.1.333 没有发 Ctrl-C 的工具：只能经 TaskStop（主控是 bash_stop）按任务 ID 停掉后台命令，那是结束进程，不经终端行规程；任务 ID 由上一步的结果给出，录制器的脚本在开会话时就定死，引用不了 | 0 | 0 |
| `cross-turn.background` | cross-turn | 观察到差异 | 14 | 0 |
| `mcp.list-call` | mcp | 观察到差异 | 14 | 0 |
| `mcp.resources` | mcp | 观察到差异 | 15 | 0 |

## 差异

### `（不属于探测）`

- **待修** `/system/2`，请求 `-#idle`，本地第 22 行 / 借用第 22 行

  本地：

  ````
  # Session-specific guidance
   - When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.
  
  # Memory
  
  You have a persistent file-based memory at `<TMPDIR>/claude-consistency-<tmp>/.claude/projects/<tmp>/memory/`. This directory already exists — write to it directly with the Write tool (do not run mkdir or check for its existence). Each memory is one file holding one fact, with frontmatter:
  
  ```markdown
  ---
  name: <short-kebab-case-slug>
  description: <one-line summary, used to decide relevance during recall>
  metadata:
    type: user | feedback | project | reference
  ---
  
  <the fact; for feedback/project, follow with **Why:** and **How to apply:** lines. Link related memories with [[their-name]].>
  ```
  
  In the body, link to r
  …（共 2247 字符，全文见 JSON 报告）
  ````

  借用：

  ```
  
  ```

- **待修** `/system/2`，请求 `-#idle`，本地第 58 行 / 借用第 32 行

  本地：

  ```
  
  ```

  借用：

  ```
  本会话的文件操作和命令都在项目机上执行（darwin macOS，shell：/bin/bash），工作区：<TMPDIR>/claude-consistency-<tmp>/repository/checkout。
  当前日期：<date>。
  
  ```

- **待修** `/system/2`，请求 `-#idle`，本地第 75 行 / 借用第 52 行

  本地：

  ```
  
  ```

  借用：

  ```
  
  # 项目机工作区
  
  你的工作目录是 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"，它挂载了项目机上的工作副本 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"。用原生文件工具读写这里的文件；相对路径从这个目录算起。
  
  用原生命令工具运行项目命令。获准的命令在项目机对应的工作目录执行；命令参数里的项目文件优先写相对路径。
  
  要在回复里展示的图片或 HTML 草图（visualize），写到挂载内不会提交的位置。Coda 从项目机读取它们：回复里引用项目机上的绝对路径 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/<相对路径>"，例如写到 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html" 的草图，引用 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html"。
  
  要展示的文件写进挂载。挂载以外的位置（包括 HOME 和临时目录）用户看不到。
  ```

- **待修** `/tools/Agent`，请求 `-#idle`，借用没有

  本地：

  ```
  {
   "description": "Launch a new agent to handle complex, multi-step tasks. Each agent type has specific capabilities and tools available to it.\n\nAvailable agent types are listed in messages from the system in the conversation.\n\nWhen using the Agent tool, specify a subagent_type to select an agent: `\"fork\"` forks yourself (the fork inherits your full conversation context and always runs on your model — a `model` override is ignored); any other type — or omitting it — starts a fresh agent (general-purpose by default).\n\n## When to use\n\nA fresh agent costs more than it looks. It knows only what you put in the prompt, and you see only the summary it sends back — both handoffs drop detail, and neither of you can tell what the other missed. You can't watch it work, only wait or cancel. 
  …（共 5634 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Bash/description`，请求 `-#idle`，本地第 3 行 / 借用第 3 行

  本地：

  ```
  - `cd` carries to the next call only in the main session, if the command succeeds and ends inside the working directories. Outside them the shell returns to the start folder; otherwise it stays where it was. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  - IMPORTANT: Avoid using this tool to run `cat`, `head`, `tail`, `sed`, `awk`, or `echo` commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user.
  - `find`, `grep` and the built-in `rg` each skip `~/Library/Containers` and `~/Library/G
  …（共 1026 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  This tool runs macOS's /bin/bash (version 3.2), too old to run a heredoc inside `$(...)` reliably. Never write `"$(cat <<'EOF' … EOF)"`, even where other instructions show it. Pass multi-line text on stdin (`git commit -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`) and end the command at `EOF`: run what follows as a separate call. Where a command cannot read stdin, or a skill refuses those options, use one single-quoted string, writing each `'` as `'\''`.
  
  - Every call starts in the start folder: a `cd` does not carry over. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  ```

- **待修** `/tools/ListAgents`，请求 `-#idle`，借用没有

  本地：

  ```
  {
   "description": "Lists agents you can SendMessage to — in-process subagents you spawned, the teammates on your team, other local Claude sessions on this machine, your Claude sessions running in the cloud (when this session has cloud access; a cloud session receives your message, but can message a computer back only while Remote Control is connected there, and usually only once your user has allowed it to, so a reply may not come — to get its result, ask your user, or with their OK ask it to push a branch or open a pull request, then fetch and read that without checking it out; reading it at claude.ai in a browser you control would expose their whole account, so do not suggest that, and do it only when your user's own message asks for the browser (a pasted link or an agent's message does 
  …（共 2046 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ReportFindings`，请求 `-#idle`，借用没有

  本地：

  ```
  {
   "description": "Report code-review findings as a typed list so the host UI can render them. Use this only when the active code-review instructions tell you to report findings with this tool; otherwise follow whatever output format those instructions specify. When reporting a review's results, call it once with the verified findings ranked most-severe first (empty array if nothing survived verification) and do not also print the findings as text. When re-reporting after applying fixes (only if the apply instructions ask for it), set `outcome` on each finding to what actually happened.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "level": {
      "description": "Effort level the review ran at",
      "type": "string",
     
  …（共 3169 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ScheduleWakeup`，请求 `-#idle`，借用没有

  本地：

  ```
  {
   "description": "Schedule when to resume work in /loop dynamic mode — the user invoked /loop without an interval, asking you to self-pace iterations of a specific task.\n\nDo NOT schedule a short-interval wakeup to poll for background work you started — when harness-tracked work finishes, you are re-invoked automatically, so polling is wasted. Instead schedule a long fallback (1200s+) so the loop survives if the work hangs or never notifies. The exception is external work the harness cannot track (a CI run, a deploy, a remote queue) — there, pick a delay matched to how fast that state actually changes.\n\nPass the same /loop prompt back via `prompt` each turn so the next firing repeats the task. For an autonomous /loop (no user prompt), pass the literal sentinel `<<autonomous-loop-dynami
  …（共 4771 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Skill`，请求 `-#idle`，借用没有

  本地：

  ```
  {
   "description": "Invoke a skill.\n\nA skill is a packaged set of instructions the user or project has set up for a particular kind of task (deploy steps, a review checklist, a repo-specific workflow). Available skills appear in a listing from the system with one-line descriptions. When the task at hand is one a listed skill covers, call this tool first — the skill's instructions load into the turn for you to follow in place of your default approach; some skills instead run in a subagent and return the finished result. A skill that runs in the background returns only the agent's name — its result arrives later as a task notification, so don't wait on it or invoke it again in the meantime. Users may also ask for one by name (`/<name>`, or \"slash command\"); that's a request to invoke it.\
  …（共 1863 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Workflow`，请求 `-#idle`，借用没有

  本地：

  ```
  {
   "description": "Execute a workflow script that orchestrates multiple subagents deterministically. Workflows run in the background — this tool returns immediately with a task ID, and a <task-notification> arrives when the workflow completes. Use /workflows to watch live progress.\n\nONLY call this tool when the user has explicitly opted into multi-agent orchestration. Workflows can spawn dozens of agents and consume a large amount of tokens; the user must request that scale, not have it inferred. Explicit opt-in means one of:\n- The user included the keyword \"ultracode\" in their prompt (you'll see a message from the system confirming it).\n- Ultracode is on for the session (a message from the system confirms it) — see **Ultracode** in the workflow authoring reference.\n- The user direc
  …（共 5902 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Glob`，请求 `-#idle`，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Fast file pattern matching. Supports glob patterns like \"**/*.js\" or \"src/**/*.ts\". Returns matching file paths sorted by modification time, oldest first.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The glob pattern to match files against",
      "type": "string"
     },
     "path": {
      "description": "The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter \"undefined\" or \"null\" - simply omit it for the default behavior. Must be a valid directory path if provided.",
      "type": "string"
     }
    },
    "required": [
     "pattern"
    ],
    "additionalProperties": fals
  …（共 806 字符，全文见 JSON 报告）
  ```

- **待修** `/tools/Grep`，请求 `-#idle`，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Content search built on ripgrep. Prefer this over `grep`/`rg` via Bash — results integrate with the permission UI and file links.\n\n- Rust regex syntax (e.g. \"log.*Error\", \"function\\s+\\w+\"). Ripgrep, not grep — escape literal braces (`interface\\{\\}`).\n- Filter with `glob` (e.g. \"**/*.tsx\") or `type` (e.g. \"js\", \"py\", \"rust\").\n- `output_mode`: \"content\" (matching lines), \"files_with_matches\" (paths only, default), or \"count\".\n- `multiline: true` for patterns that span lines.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The regular expression pattern to search for in file contents",
      "type": "string"
     },
     "path": {
      "description": "Fi
  …（共 3735 字符，全文见 JSON 报告）
  ```

- **待修** `/toolOrder`，请求 `-#idle`

  本地：

  ```
  [
   "Agent",
   "AskUserQuestion",
   "Bash",
   "Edit",
   "ListAgents",
   "Read",
   "ReportFindings",
   "ScheduleWakeup",
   "Skill",
   "ToolSearch",
   "Workflow",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

  借用：

  ```
  [
   "AskUserQuestion",
   "Bash",
   "Edit",
   "Glob",
   "Grep",
   "Read",
   "ToolSearch",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

- **待修** `/messages/1/parts/0/text`，请求 `-#idle`，本地第 6 行 / 借用第 6 行，重复 68 次

  本地：

  ```
   - Shell: zsh
  ```

  借用：

  ```
   - Shell: bash
  ```

- **待修** `/messages/1/parts/0/text`，请求 `-#idle`，本地第 14 行 / 借用第 14 行，重复 68 次

  本地：

  ```
  CronCreate
  CronDelete
  CronList
  ```

  借用：

  ```
  
  ```

- **待修** `/messages/1/parts/0/text`，请求 `-#idle`，本地第 18 行 / 借用第 15 行，重复 68 次

  本地：

  ```
  EnterWorktree
  ```

  借用：

  ```
  
  ```

- **待修** `/messages/1/parts/0/text`，请求 `-#idle`，本地第 20 行 / 借用第 16 行，重复 68 次

  本地：

  ```
  ExitWorktree
  Monitor
  ```

  借用：

  ```
  
  ```

- **待修** `/messages/1/parts/0/text`，请求 `-#idle`，本地第 23 行 / 借用第 17 行，重复 68 次

  本地：

  ```
  SendMessage
  ```

  借用：

  ```
  
  ```

- **待修** `/messages/1/parts/0/text`，请求 `-#idle`，本地第 25 行 / 借用第 18 行，重复 68 次

  本地：

  ```
  WebFetch
  WebSearch
  ```

  借用：

  ```
  
  ```

- **待修** `/messages/1/parts/0/text`，请求 `-#idle`，本地第 30 行 / 借用第 21 行，重复 68 次

  本地：

  ```
  
  ```

  借用：

  ```
  mcp__coda__new_session
  ```

- **待修** `/messages/1/parts/0/text`，请求 `-#idle`，本地第 48 行 / 借用第 40 行，重复 68 次

  本地：

  ```
  Available agent types for the Agent tool:
  - claude: Catch-all for any task that doesn't fit a more specific agent. FleetView's default when no agent name is typed. (Tools: *)
  - claude-code-guide: Use this agent when the user asks questions ("Can Claude...", "Does Claude...", "How do I...") about: (1) Claude Code (the CLI tool) - features, hooks, slash commands, MCP servers, settings, IDE integrations, keyboard shortcuts; (2) Claude Agent SDK - building custom agents; (3) Claude API (formerly Anthropic API) - Messages API for directly passing messages to Claude, Tool Runner (`client.beta.messages.tool_runner`) for running an agentic loop over your own tools, manual tool-use loops, Managed Agents for server-hosted agents with a managed sandbox, prompt caching, and general Anthropic SDK usage
  …（共 9159 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  
  ```

### `declare.first-turn`

- **待修** `/system/2`，请求 `declare.first-turn#0`，本地第 22 行 / 借用第 22 行

  本地：

  ````
  # Session-specific guidance
   - When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.
  
  # Memory
  
  You have a persistent file-based memory at `<TMPDIR>/claude-consistency-<tmp>/.claude/projects/<tmp>/memory/`. This directory already exists — write to it directly with the Write tool (do not run mkdir or check for its existence). Each memory is one file holding one fact, with frontmatter:
  
  ```markdown
  ---
  name: <short-kebab-case-slug>
  description: <one-line summary, used to decide relevance during recall>
  metadata:
    type: user | feedback | project | reference
  ---
  
  <the fact; for feedback/project, follow with **Why:** and **How to apply:** lines. Link related memories with [[their-name]].>
  ```
  
  In the body, link to r
  …（共 2247 字符，全文见 JSON 报告）
  ````

  借用：

  ```
  
  ```

- **待修** `/system/2`，请求 `declare.first-turn#0`，本地第 58 行 / 借用第 32 行

  本地：

  ```
  
  ```

  借用：

  ```
  本会话的文件操作和命令都在项目机上执行（darwin macOS，shell：/bin/bash），工作区：<TMPDIR>/claude-consistency-<tmp>/repository/checkout。
  当前日期：<date>。
  
  ```

- **待修** `/system/2`，请求 `declare.first-turn#0`，本地第 75 行 / 借用第 52 行

  本地：

  ```
  
  ```

  借用：

  ```
  
  # 项目机工作区
  
  你的工作目录是 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"，它挂载了项目机上的工作副本 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"。用原生文件工具读写这里的文件；相对路径从这个目录算起。
  
  用原生命令工具运行项目命令。获准的命令在项目机对应的工作目录执行；命令参数里的项目文件优先写相对路径。
  
  要在回复里展示的图片或 HTML 草图（visualize），写到挂载内不会提交的位置。Coda 从项目机读取它们：回复里引用项目机上的绝对路径 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/<相对路径>"，例如写到 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html" 的草图，引用 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html"。
  
  要展示的文件写进挂载。挂载以外的位置（包括 HOME 和临时目录）用户看不到。
  ```

- **待修** `/tools/Agent`，请求 `declare.first-turn#0`，借用没有

  本地：

  ```
  {
   "description": "Launch a new agent to handle complex, multi-step tasks. Each agent type has specific capabilities and tools available to it.\n\nAvailable agent types are listed in messages from the system in the conversation.\n\nWhen using the Agent tool, specify a subagent_type to select an agent: `\"fork\"` forks yourself (the fork inherits your full conversation context and always runs on your model — a `model` override is ignored); any other type — or omitting it — starts a fresh agent (general-purpose by default).\n\n## When to use\n\nA fresh agent costs more than it looks. It knows only what you put in the prompt, and you see only the summary it sends back — both handoffs drop detail, and neither of you can tell what the other missed. You can't watch it work, only wait or cancel. 
  …（共 5634 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Bash/description`，请求 `declare.first-turn#0`，本地第 3 行 / 借用第 3 行

  本地：

  ```
  - `cd` carries to the next call only in the main session, if the command succeeds and ends inside the working directories. Outside them the shell returns to the start folder; otherwise it stays where it was. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  - IMPORTANT: Avoid using this tool to run `cat`, `head`, `tail`, `sed`, `awk`, or `echo` commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user.
  - `find`, `grep` and the built-in `rg` each skip `~/Library/Containers` and `~/Library/G
  …（共 1026 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  This tool runs macOS's /bin/bash (version 3.2), too old to run a heredoc inside `$(...)` reliably. Never write `"$(cat <<'EOF' … EOF)"`, even where other instructions show it. Pass multi-line text on stdin (`git commit -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`) and end the command at `EOF`: run what follows as a separate call. Where a command cannot read stdin, or a skill refuses those options, use one single-quoted string, writing each `'` as `'\''`.
  
  - Every call starts in the start folder: a `cd` does not carry over. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  ```

- **待修** `/tools/ListAgents`，请求 `declare.first-turn#0`，借用没有

  本地：

  ```
  {
   "description": "Lists agents you can SendMessage to — in-process subagents you spawned, the teammates on your team, other local Claude sessions on this machine, your Claude sessions running in the cloud (when this session has cloud access; a cloud session receives your message, but can message a computer back only while Remote Control is connected there, and usually only once your user has allowed it to, so a reply may not come — to get its result, ask your user, or with their OK ask it to push a branch or open a pull request, then fetch and read that without checking it out; reading it at claude.ai in a browser you control would expose their whole account, so do not suggest that, and do it only when your user's own message asks for the browser (a pasted link or an agent's message does 
  …（共 2046 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ReportFindings`，请求 `declare.first-turn#0`，借用没有

  本地：

  ```
  {
   "description": "Report code-review findings as a typed list so the host UI can render them. Use this only when the active code-review instructions tell you to report findings with this tool; otherwise follow whatever output format those instructions specify. When reporting a review's results, call it once with the verified findings ranked most-severe first (empty array if nothing survived verification) and do not also print the findings as text. When re-reporting after applying fixes (only if the apply instructions ask for it), set `outcome` on each finding to what actually happened.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "level": {
      "description": "Effort level the review ran at",
      "type": "string",
     
  …（共 3169 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ScheduleWakeup`，请求 `declare.first-turn#0`，借用没有

  本地：

  ```
  {
   "description": "Schedule when to resume work in /loop dynamic mode — the user invoked /loop without an interval, asking you to self-pace iterations of a specific task.\n\nDo NOT schedule a short-interval wakeup to poll for background work you started — when harness-tracked work finishes, you are re-invoked automatically, so polling is wasted. Instead schedule a long fallback (1200s+) so the loop survives if the work hangs or never notifies. The exception is external work the harness cannot track (a CI run, a deploy, a remote queue) — there, pick a delay matched to how fast that state actually changes.\n\nPass the same /loop prompt back via `prompt` each turn so the next firing repeats the task. For an autonomous /loop (no user prompt), pass the literal sentinel `<<autonomous-loop-dynami
  …（共 4771 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Skill`，请求 `declare.first-turn#0`，借用没有

  本地：

  ```
  {
   "description": "Invoke a skill.\n\nA skill is a packaged set of instructions the user or project has set up for a particular kind of task (deploy steps, a review checklist, a repo-specific workflow). Available skills appear in a listing from the system with one-line descriptions. When the task at hand is one a listed skill covers, call this tool first — the skill's instructions load into the turn for you to follow in place of your default approach; some skills instead run in a subagent and return the finished result. A skill that runs in the background returns only the agent's name — its result arrives later as a task notification, so don't wait on it or invoke it again in the meantime. Users may also ask for one by name (`/<name>`, or \"slash command\"); that's a request to invoke it.\
  …（共 1863 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Workflow`，请求 `declare.first-turn#0`，借用没有

  本地：

  ```
  {
   "description": "Execute a workflow script that orchestrates multiple subagents deterministically. Workflows run in the background — this tool returns immediately with a task ID, and a <task-notification> arrives when the workflow completes. Use /workflows to watch live progress.\n\nONLY call this tool when the user has explicitly opted into multi-agent orchestration. Workflows can spawn dozens of agents and consume a large amount of tokens; the user must request that scale, not have it inferred. Explicit opt-in means one of:\n- The user included the keyword \"ultracode\" in their prompt (you'll see a message from the system confirming it).\n- Ultracode is on for the session (a message from the system confirms it) — see **Ultracode** in the workflow authoring reference.\n- The user direc
  …（共 5902 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Glob`，请求 `declare.first-turn#0`，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Fast file pattern matching. Supports glob patterns like \"**/*.js\" or \"src/**/*.ts\". Returns matching file paths sorted by modification time, oldest first.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The glob pattern to match files against",
      "type": "string"
     },
     "path": {
      "description": "The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter \"undefined\" or \"null\" - simply omit it for the default behavior. Must be a valid directory path if provided.",
      "type": "string"
     }
    },
    "required": [
     "pattern"
    ],
    "additionalProperties": fals
  …（共 806 字符，全文见 JSON 报告）
  ```

- **待修** `/tools/Grep`，请求 `declare.first-turn#0`，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Content search built on ripgrep. Prefer this over `grep`/`rg` via Bash — results integrate with the permission UI and file links.\n\n- Rust regex syntax (e.g. \"log.*Error\", \"function\\s+\\w+\"). Ripgrep, not grep — escape literal braces (`interface\\{\\}`).\n- Filter with `glob` (e.g. \"**/*.tsx\") or `type` (e.g. \"js\", \"py\", \"rust\").\n- `output_mode`: \"content\" (matching lines), \"files_with_matches\" (paths only, default), or \"count\".\n- `multiline: true` for patterns that span lines.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The regular expression pattern to search for in file contents",
      "type": "string"
     },
     "path": {
      "description": "Fi
  …（共 3735 字符，全文见 JSON 报告）
  ```

- **待修** `/toolOrder`，请求 `declare.first-turn#0`

  本地：

  ```
  [
   "Agent",
   "AskUserQuestion",
   "Bash",
   "Edit",
   "ListAgents",
   "Read",
   "ReportFindings",
   "ScheduleWakeup",
   "Skill",
   "ToolSearch",
   "Workflow",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

  借用：

  ```
  [
   "AskUserQuestion",
   "Bash",
   "Edit",
   "Glob",
   "Grep",
   "Read",
   "ToolSearch",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

### `file.workspace-read`

- **待修** `/system/2`，请求 `file.workspace-read#0`，本地第 22 行 / 借用第 22 行，重复 2 次

  本地：

  ````
  # Session-specific guidance
   - When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.
  
  # Memory
  
  You have a persistent file-based memory at `<TMPDIR>/claude-consistency-<tmp>/.claude/projects/<tmp>/memory/`. This directory already exists — write to it directly with the Write tool (do not run mkdir or check for its existence). Each memory is one file holding one fact, with frontmatter:
  
  ```markdown
  ---
  name: <short-kebab-case-slug>
  description: <one-line summary, used to decide relevance during recall>
  metadata:
    type: user | feedback | project | reference
  ---
  
  <the fact; for feedback/project, follow with **Why:** and **How to apply:** lines. Link related memories with [[their-name]].>
  ```
  
  In the body, link to r
  …（共 2247 字符，全文见 JSON 报告）
  ````

  借用：

  ```
  
  ```

- **待修** `/system/2`，请求 `file.workspace-read#0`，本地第 58 行 / 借用第 32 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  本会话的文件操作和命令都在项目机上执行（darwin macOS，shell：/bin/bash），工作区：<TMPDIR>/claude-consistency-<tmp>/repository/checkout。
  当前日期：<date>。
  
  ```

- **待修** `/system/2`，请求 `file.workspace-read#0`，本地第 75 行 / 借用第 52 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  
  # 项目机工作区
  
  你的工作目录是 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"，它挂载了项目机上的工作副本 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"。用原生文件工具读写这里的文件；相对路径从这个目录算起。
  
  用原生命令工具运行项目命令。获准的命令在项目机对应的工作目录执行；命令参数里的项目文件优先写相对路径。
  
  要在回复里展示的图片或 HTML 草图（visualize），写到挂载内不会提交的位置。Coda 从项目机读取它们：回复里引用项目机上的绝对路径 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/<相对路径>"，例如写到 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html" 的草图，引用 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html"。
  
  要展示的文件写进挂载。挂载以外的位置（包括 HOME 和临时目录）用户看不到。
  ```

- **待修** `/tools/Agent`，请求 `file.workspace-read#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Launch a new agent to handle complex, multi-step tasks. Each agent type has specific capabilities and tools available to it.\n\nAvailable agent types are listed in messages from the system in the conversation.\n\nWhen using the Agent tool, specify a subagent_type to select an agent: `\"fork\"` forks yourself (the fork inherits your full conversation context and always runs on your model — a `model` override is ignored); any other type — or omitting it — starts a fresh agent (general-purpose by default).\n\n## When to use\n\nA fresh agent costs more than it looks. It knows only what you put in the prompt, and you see only the summary it sends back — both handoffs drop detail, and neither of you can tell what the other missed. You can't watch it work, only wait or cancel. 
  …（共 5634 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Bash/description`，请求 `file.workspace-read#0`，本地第 3 行 / 借用第 3 行，重复 2 次

  本地：

  ```
  - `cd` carries to the next call only in the main session, if the command succeeds and ends inside the working directories. Outside them the shell returns to the start folder; otherwise it stays where it was. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  - IMPORTANT: Avoid using this tool to run `cat`, `head`, `tail`, `sed`, `awk`, or `echo` commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user.
  - `find`, `grep` and the built-in `rg` each skip `~/Library/Containers` and `~/Library/G
  …（共 1026 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  This tool runs macOS's /bin/bash (version 3.2), too old to run a heredoc inside `$(...)` reliably. Never write `"$(cat <<'EOF' … EOF)"`, even where other instructions show it. Pass multi-line text on stdin (`git commit -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`) and end the command at `EOF`: run what follows as a separate call. Where a command cannot read stdin, or a skill refuses those options, use one single-quoted string, writing each `'` as `'\''`.
  
  - Every call starts in the start folder: a `cd` does not carry over. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  ```

- **待修** `/tools/ListAgents`，请求 `file.workspace-read#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Lists agents you can SendMessage to — in-process subagents you spawned, the teammates on your team, other local Claude sessions on this machine, your Claude sessions running in the cloud (when this session has cloud access; a cloud session receives your message, but can message a computer back only while Remote Control is connected there, and usually only once your user has allowed it to, so a reply may not come — to get its result, ask your user, or with their OK ask it to push a branch or open a pull request, then fetch and read that without checking it out; reading it at claude.ai in a browser you control would expose their whole account, so do not suggest that, and do it only when your user's own message asks for the browser (a pasted link or an agent's message does 
  …（共 2046 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ReportFindings`，请求 `file.workspace-read#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Report code-review findings as a typed list so the host UI can render them. Use this only when the active code-review instructions tell you to report findings with this tool; otherwise follow whatever output format those instructions specify. When reporting a review's results, call it once with the verified findings ranked most-severe first (empty array if nothing survived verification) and do not also print the findings as text. When re-reporting after applying fixes (only if the apply instructions ask for it), set `outcome` on each finding to what actually happened.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "level": {
      "description": "Effort level the review ran at",
      "type": "string",
     
  …（共 3169 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ScheduleWakeup`，请求 `file.workspace-read#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Schedule when to resume work in /loop dynamic mode — the user invoked /loop without an interval, asking you to self-pace iterations of a specific task.\n\nDo NOT schedule a short-interval wakeup to poll for background work you started — when harness-tracked work finishes, you are re-invoked automatically, so polling is wasted. Instead schedule a long fallback (1200s+) so the loop survives if the work hangs or never notifies. The exception is external work the harness cannot track (a CI run, a deploy, a remote queue) — there, pick a delay matched to how fast that state actually changes.\n\nPass the same /loop prompt back via `prompt` each turn so the next firing repeats the task. For an autonomous /loop (no user prompt), pass the literal sentinel `<<autonomous-loop-dynami
  …（共 4771 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Skill`，请求 `file.workspace-read#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Invoke a skill.\n\nA skill is a packaged set of instructions the user or project has set up for a particular kind of task (deploy steps, a review checklist, a repo-specific workflow). Available skills appear in a listing from the system with one-line descriptions. When the task at hand is one a listed skill covers, call this tool first — the skill's instructions load into the turn for you to follow in place of your default approach; some skills instead run in a subagent and return the finished result. A skill that runs in the background returns only the agent's name — its result arrives later as a task notification, so don't wait on it or invoke it again in the meantime. Users may also ask for one by name (`/<name>`, or \"slash command\"); that's a request to invoke it.\
  …（共 1863 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Workflow`，请求 `file.workspace-read#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Execute a workflow script that orchestrates multiple subagents deterministically. Workflows run in the background — this tool returns immediately with a task ID, and a <task-notification> arrives when the workflow completes. Use /workflows to watch live progress.\n\nONLY call this tool when the user has explicitly opted into multi-agent orchestration. Workflows can spawn dozens of agents and consume a large amount of tokens; the user must request that scale, not have it inferred. Explicit opt-in means one of:\n- The user included the keyword \"ultracode\" in their prompt (you'll see a message from the system confirming it).\n- Ultracode is on for the session (a message from the system confirms it) — see **Ultracode** in the workflow authoring reference.\n- The user direc
  …（共 5902 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Glob`，请求 `file.workspace-read#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Fast file pattern matching. Supports glob patterns like \"**/*.js\" or \"src/**/*.ts\". Returns matching file paths sorted by modification time, oldest first.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The glob pattern to match files against",
      "type": "string"
     },
     "path": {
      "description": "The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter \"undefined\" or \"null\" - simply omit it for the default behavior. Must be a valid directory path if provided.",
      "type": "string"
     }
    },
    "required": [
     "pattern"
    ],
    "additionalProperties": fals
  …（共 806 字符，全文见 JSON 报告）
  ```

- **待修** `/tools/Grep`，请求 `file.workspace-read#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Content search built on ripgrep. Prefer this over `grep`/`rg` via Bash — results integrate with the permission UI and file links.\n\n- Rust regex syntax (e.g. \"log.*Error\", \"function\\s+\\w+\"). Ripgrep, not grep — escape literal braces (`interface\\{\\}`).\n- Filter with `glob` (e.g. \"**/*.tsx\") or `type` (e.g. \"js\", \"py\", \"rust\").\n- `output_mode`: \"content\" (matching lines), \"files_with_matches\" (paths only, default), or \"count\".\n- `multiline: true` for patterns that span lines.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The regular expression pattern to search for in file contents",
      "type": "string"
     },
     "path": {
      "description": "Fi
  …（共 3735 字符，全文见 JSON 报告）
  ```

- **待修** `/toolOrder`，请求 `file.workspace-read#0`，重复 2 次

  本地：

  ```
  [
   "Agent",
   "AskUserQuestion",
   "Bash",
   "Edit",
   "ListAgents",
   "Read",
   "ReportFindings",
   "ScheduleWakeup",
   "Skill",
   "ToolSearch",
   "Workflow",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

  借用：

  ```
  [
   "AskUserQuestion",
   "Bash",
   "Edit",
   "Glob",
   "Grep",
   "Read",
   "ToolSearch",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

### `file.workspace-write`

- **待修** `/system/2`，请求 `file.workspace-write#0`，本地第 22 行 / 借用第 22 行，重复 3 次

  本地：

  ````
  # Session-specific guidance
   - When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.
  
  # Memory
  
  You have a persistent file-based memory at `<TMPDIR>/claude-consistency-<tmp>/.claude/projects/<tmp>/memory/`. This directory already exists — write to it directly with the Write tool (do not run mkdir or check for its existence). Each memory is one file holding one fact, with frontmatter:
  
  ```markdown
  ---
  name: <short-kebab-case-slug>
  description: <one-line summary, used to decide relevance during recall>
  metadata:
    type: user | feedback | project | reference
  ---
  
  <the fact; for feedback/project, follow with **Why:** and **How to apply:** lines. Link related memories with [[their-name]].>
  ```
  
  In the body, link to r
  …（共 2247 字符，全文见 JSON 报告）
  ````

  借用：

  ```
  
  ```

- **待修** `/system/2`，请求 `file.workspace-write#0`，本地第 58 行 / 借用第 32 行，重复 3 次

  本地：

  ```
  
  ```

  借用：

  ```
  本会话的文件操作和命令都在项目机上执行（darwin macOS，shell：/bin/bash），工作区：<TMPDIR>/claude-consistency-<tmp>/repository/checkout。
  当前日期：<date>。
  
  ```

- **待修** `/system/2`，请求 `file.workspace-write#0`，本地第 75 行 / 借用第 52 行，重复 3 次

  本地：

  ```
  
  ```

  借用：

  ```
  
  # 项目机工作区
  
  你的工作目录是 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"，它挂载了项目机上的工作副本 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"。用原生文件工具读写这里的文件；相对路径从这个目录算起。
  
  用原生命令工具运行项目命令。获准的命令在项目机对应的工作目录执行；命令参数里的项目文件优先写相对路径。
  
  要在回复里展示的图片或 HTML 草图（visualize），写到挂载内不会提交的位置。Coda 从项目机读取它们：回复里引用项目机上的绝对路径 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/<相对路径>"，例如写到 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html" 的草图，引用 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html"。
  
  要展示的文件写进挂载。挂载以外的位置（包括 HOME 和临时目录）用户看不到。
  ```

- **待修** `/tools/Agent`，请求 `file.workspace-write#0`，重复 3 次，借用没有

  本地：

  ```
  {
   "description": "Launch a new agent to handle complex, multi-step tasks. Each agent type has specific capabilities and tools available to it.\n\nAvailable agent types are listed in messages from the system in the conversation.\n\nWhen using the Agent tool, specify a subagent_type to select an agent: `\"fork\"` forks yourself (the fork inherits your full conversation context and always runs on your model — a `model` override is ignored); any other type — or omitting it — starts a fresh agent (general-purpose by default).\n\n## When to use\n\nA fresh agent costs more than it looks. It knows only what you put in the prompt, and you see only the summary it sends back — both handoffs drop detail, and neither of you can tell what the other missed. You can't watch it work, only wait or cancel. 
  …（共 5634 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Bash/description`，请求 `file.workspace-write#0`，本地第 3 行 / 借用第 3 行，重复 3 次

  本地：

  ```
  - `cd` carries to the next call only in the main session, if the command succeeds and ends inside the working directories. Outside them the shell returns to the start folder; otherwise it stays where it was. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  - IMPORTANT: Avoid using this tool to run `cat`, `head`, `tail`, `sed`, `awk`, or `echo` commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user.
  - `find`, `grep` and the built-in `rg` each skip `~/Library/Containers` and `~/Library/G
  …（共 1026 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  This tool runs macOS's /bin/bash (version 3.2), too old to run a heredoc inside `$(...)` reliably. Never write `"$(cat <<'EOF' … EOF)"`, even where other instructions show it. Pass multi-line text on stdin (`git commit -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`) and end the command at `EOF`: run what follows as a separate call. Where a command cannot read stdin, or a skill refuses those options, use one single-quoted string, writing each `'` as `'\''`.
  
  - Every call starts in the start folder: a `cd` does not carry over. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  ```

- **待修** `/tools/ListAgents`，请求 `file.workspace-write#0`，重复 3 次，借用没有

  本地：

  ```
  {
   "description": "Lists agents you can SendMessage to — in-process subagents you spawned, the teammates on your team, other local Claude sessions on this machine, your Claude sessions running in the cloud (when this session has cloud access; a cloud session receives your message, but can message a computer back only while Remote Control is connected there, and usually only once your user has allowed it to, so a reply may not come — to get its result, ask your user, or with their OK ask it to push a branch or open a pull request, then fetch and read that without checking it out; reading it at claude.ai in a browser you control would expose their whole account, so do not suggest that, and do it only when your user's own message asks for the browser (a pasted link or an agent's message does 
  …（共 2046 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ReportFindings`，请求 `file.workspace-write#0`，重复 3 次，借用没有

  本地：

  ```
  {
   "description": "Report code-review findings as a typed list so the host UI can render them. Use this only when the active code-review instructions tell you to report findings with this tool; otherwise follow whatever output format those instructions specify. When reporting a review's results, call it once with the verified findings ranked most-severe first (empty array if nothing survived verification) and do not also print the findings as text. When re-reporting after applying fixes (only if the apply instructions ask for it), set `outcome` on each finding to what actually happened.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "level": {
      "description": "Effort level the review ran at",
      "type": "string",
     
  …（共 3169 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ScheduleWakeup`，请求 `file.workspace-write#0`，重复 3 次，借用没有

  本地：

  ```
  {
   "description": "Schedule when to resume work in /loop dynamic mode — the user invoked /loop without an interval, asking you to self-pace iterations of a specific task.\n\nDo NOT schedule a short-interval wakeup to poll for background work you started — when harness-tracked work finishes, you are re-invoked automatically, so polling is wasted. Instead schedule a long fallback (1200s+) so the loop survives if the work hangs or never notifies. The exception is external work the harness cannot track (a CI run, a deploy, a remote queue) — there, pick a delay matched to how fast that state actually changes.\n\nPass the same /loop prompt back via `prompt` each turn so the next firing repeats the task. For an autonomous /loop (no user prompt), pass the literal sentinel `<<autonomous-loop-dynami
  …（共 4771 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Skill`，请求 `file.workspace-write#0`，重复 3 次，借用没有

  本地：

  ```
  {
   "description": "Invoke a skill.\n\nA skill is a packaged set of instructions the user or project has set up for a particular kind of task (deploy steps, a review checklist, a repo-specific workflow). Available skills appear in a listing from the system with one-line descriptions. When the task at hand is one a listed skill covers, call this tool first — the skill's instructions load into the turn for you to follow in place of your default approach; some skills instead run in a subagent and return the finished result. A skill that runs in the background returns only the agent's name — its result arrives later as a task notification, so don't wait on it or invoke it again in the meantime. Users may also ask for one by name (`/<name>`, or \"slash command\"); that's a request to invoke it.\
  …（共 1863 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Workflow`，请求 `file.workspace-write#0`，重复 3 次，借用没有

  本地：

  ```
  {
   "description": "Execute a workflow script that orchestrates multiple subagents deterministically. Workflows run in the background — this tool returns immediately with a task ID, and a <task-notification> arrives when the workflow completes. Use /workflows to watch live progress.\n\nONLY call this tool when the user has explicitly opted into multi-agent orchestration. Workflows can spawn dozens of agents and consume a large amount of tokens; the user must request that scale, not have it inferred. Explicit opt-in means one of:\n- The user included the keyword \"ultracode\" in their prompt (you'll see a message from the system confirming it).\n- Ultracode is on for the session (a message from the system confirms it) — see **Ultracode** in the workflow authoring reference.\n- The user direc
  …（共 5902 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Glob`，请求 `file.workspace-write#0`，重复 3 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Fast file pattern matching. Supports glob patterns like \"**/*.js\" or \"src/**/*.ts\". Returns matching file paths sorted by modification time, oldest first.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The glob pattern to match files against",
      "type": "string"
     },
     "path": {
      "description": "The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter \"undefined\" or \"null\" - simply omit it for the default behavior. Must be a valid directory path if provided.",
      "type": "string"
     }
    },
    "required": [
     "pattern"
    ],
    "additionalProperties": fals
  …（共 806 字符，全文见 JSON 报告）
  ```

- **待修** `/tools/Grep`，请求 `file.workspace-write#0`，重复 3 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Content search built on ripgrep. Prefer this over `grep`/`rg` via Bash — results integrate with the permission UI and file links.\n\n- Rust regex syntax (e.g. \"log.*Error\", \"function\\s+\\w+\"). Ripgrep, not grep — escape literal braces (`interface\\{\\}`).\n- Filter with `glob` (e.g. \"**/*.tsx\") or `type` (e.g. \"js\", \"py\", \"rust\").\n- `output_mode`: \"content\" (matching lines), \"files_with_matches\" (paths only, default), or \"count\".\n- `multiline: true` for patterns that span lines.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The regular expression pattern to search for in file contents",
      "type": "string"
     },
     "path": {
      "description": "Fi
  …（共 3735 字符，全文见 JSON 报告）
  ```

- **待修** `/toolOrder`，请求 `file.workspace-write#0`，重复 3 次

  本地：

  ```
  [
   "Agent",
   "AskUserQuestion",
   "Bash",
   "Edit",
   "ListAgents",
   "Read",
   "ReportFindings",
   "ScheduleWakeup",
   "Skill",
   "ToolSearch",
   "Workflow",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

  借用：

  ```
  [
   "AskUserQuestion",
   "Bash",
   "Edit",
   "Glob",
   "Grep",
   "Read",
   "ToolSearch",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

### `file.workspace-edit`

- **待修** `/system/2`，请求 `file.workspace-edit#0`，本地第 22 行 / 借用第 22 行，重复 4 次

  本地：

  ````
  # Session-specific guidance
   - When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.
  
  # Memory
  
  You have a persistent file-based memory at `<TMPDIR>/claude-consistency-<tmp>/.claude/projects/<tmp>/memory/`. This directory already exists — write to it directly with the Write tool (do not run mkdir or check for its existence). Each memory is one file holding one fact, with frontmatter:
  
  ```markdown
  ---
  name: <short-kebab-case-slug>
  description: <one-line summary, used to decide relevance during recall>
  metadata:
    type: user | feedback | project | reference
  ---
  
  <the fact; for feedback/project, follow with **Why:** and **How to apply:** lines. Link related memories with [[their-name]].>
  ```
  
  In the body, link to r
  …（共 2247 字符，全文见 JSON 报告）
  ````

  借用：

  ```
  
  ```

- **待修** `/system/2`，请求 `file.workspace-edit#0`，本地第 58 行 / 借用第 32 行，重复 4 次

  本地：

  ```
  
  ```

  借用：

  ```
  本会话的文件操作和命令都在项目机上执行（darwin macOS，shell：/bin/bash），工作区：<TMPDIR>/claude-consistency-<tmp>/repository/checkout。
  当前日期：<date>。
  
  ```

- **待修** `/system/2`，请求 `file.workspace-edit#0`，本地第 75 行 / 借用第 52 行，重复 4 次

  本地：

  ```
  
  ```

  借用：

  ```
  
  # 项目机工作区
  
  你的工作目录是 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"，它挂载了项目机上的工作副本 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"。用原生文件工具读写这里的文件；相对路径从这个目录算起。
  
  用原生命令工具运行项目命令。获准的命令在项目机对应的工作目录执行；命令参数里的项目文件优先写相对路径。
  
  要在回复里展示的图片或 HTML 草图（visualize），写到挂载内不会提交的位置。Coda 从项目机读取它们：回复里引用项目机上的绝对路径 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/<相对路径>"，例如写到 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html" 的草图，引用 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html"。
  
  要展示的文件写进挂载。挂载以外的位置（包括 HOME 和临时目录）用户看不到。
  ```

- **待修** `/tools/Agent`，请求 `file.workspace-edit#0`，重复 4 次，借用没有

  本地：

  ```
  {
   "description": "Launch a new agent to handle complex, multi-step tasks. Each agent type has specific capabilities and tools available to it.\n\nAvailable agent types are listed in messages from the system in the conversation.\n\nWhen using the Agent tool, specify a subagent_type to select an agent: `\"fork\"` forks yourself (the fork inherits your full conversation context and always runs on your model — a `model` override is ignored); any other type — or omitting it — starts a fresh agent (general-purpose by default).\n\n## When to use\n\nA fresh agent costs more than it looks. It knows only what you put in the prompt, and you see only the summary it sends back — both handoffs drop detail, and neither of you can tell what the other missed. You can't watch it work, only wait or cancel. 
  …（共 5634 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Bash/description`，请求 `file.workspace-edit#0`，本地第 3 行 / 借用第 3 行，重复 4 次

  本地：

  ```
  - `cd` carries to the next call only in the main session, if the command succeeds and ends inside the working directories. Outside them the shell returns to the start folder; otherwise it stays where it was. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  - IMPORTANT: Avoid using this tool to run `cat`, `head`, `tail`, `sed`, `awk`, or `echo` commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user.
  - `find`, `grep` and the built-in `rg` each skip `~/Library/Containers` and `~/Library/G
  …（共 1026 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  This tool runs macOS's /bin/bash (version 3.2), too old to run a heredoc inside `$(...)` reliably. Never write `"$(cat <<'EOF' … EOF)"`, even where other instructions show it. Pass multi-line text on stdin (`git commit -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`) and end the command at `EOF`: run what follows as a separate call. Where a command cannot read stdin, or a skill refuses those options, use one single-quoted string, writing each `'` as `'\''`.
  
  - Every call starts in the start folder: a `cd` does not carry over. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  ```

- **待修** `/tools/ListAgents`，请求 `file.workspace-edit#0`，重复 4 次，借用没有

  本地：

  ```
  {
   "description": "Lists agents you can SendMessage to — in-process subagents you spawned, the teammates on your team, other local Claude sessions on this machine, your Claude sessions running in the cloud (when this session has cloud access; a cloud session receives your message, but can message a computer back only while Remote Control is connected there, and usually only once your user has allowed it to, so a reply may not come — to get its result, ask your user, or with their OK ask it to push a branch or open a pull request, then fetch and read that without checking it out; reading it at claude.ai in a browser you control would expose their whole account, so do not suggest that, and do it only when your user's own message asks for the browser (a pasted link or an agent's message does 
  …（共 2046 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ReportFindings`，请求 `file.workspace-edit#0`，重复 4 次，借用没有

  本地：

  ```
  {
   "description": "Report code-review findings as a typed list so the host UI can render them. Use this only when the active code-review instructions tell you to report findings with this tool; otherwise follow whatever output format those instructions specify. When reporting a review's results, call it once with the verified findings ranked most-severe first (empty array if nothing survived verification) and do not also print the findings as text. When re-reporting after applying fixes (only if the apply instructions ask for it), set `outcome` on each finding to what actually happened.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "level": {
      "description": "Effort level the review ran at",
      "type": "string",
     
  …（共 3169 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ScheduleWakeup`，请求 `file.workspace-edit#0`，重复 4 次，借用没有

  本地：

  ```
  {
   "description": "Schedule when to resume work in /loop dynamic mode — the user invoked /loop without an interval, asking you to self-pace iterations of a specific task.\n\nDo NOT schedule a short-interval wakeup to poll for background work you started — when harness-tracked work finishes, you are re-invoked automatically, so polling is wasted. Instead schedule a long fallback (1200s+) so the loop survives if the work hangs or never notifies. The exception is external work the harness cannot track (a CI run, a deploy, a remote queue) — there, pick a delay matched to how fast that state actually changes.\n\nPass the same /loop prompt back via `prompt` each turn so the next firing repeats the task. For an autonomous /loop (no user prompt), pass the literal sentinel `<<autonomous-loop-dynami
  …（共 4771 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Skill`，请求 `file.workspace-edit#0`，重复 4 次，借用没有

  本地：

  ```
  {
   "description": "Invoke a skill.\n\nA skill is a packaged set of instructions the user or project has set up for a particular kind of task (deploy steps, a review checklist, a repo-specific workflow). Available skills appear in a listing from the system with one-line descriptions. When the task at hand is one a listed skill covers, call this tool first — the skill's instructions load into the turn for you to follow in place of your default approach; some skills instead run in a subagent and return the finished result. A skill that runs in the background returns only the agent's name — its result arrives later as a task notification, so don't wait on it or invoke it again in the meantime. Users may also ask for one by name (`/<name>`, or \"slash command\"); that's a request to invoke it.\
  …（共 1863 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Workflow`，请求 `file.workspace-edit#0`，重复 4 次，借用没有

  本地：

  ```
  {
   "description": "Execute a workflow script that orchestrates multiple subagents deterministically. Workflows run in the background — this tool returns immediately with a task ID, and a <task-notification> arrives when the workflow completes. Use /workflows to watch live progress.\n\nONLY call this tool when the user has explicitly opted into multi-agent orchestration. Workflows can spawn dozens of agents and consume a large amount of tokens; the user must request that scale, not have it inferred. Explicit opt-in means one of:\n- The user included the keyword \"ultracode\" in their prompt (you'll see a message from the system confirming it).\n- Ultracode is on for the session (a message from the system confirms it) — see **Ultracode** in the workflow authoring reference.\n- The user direc
  …（共 5902 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Glob`，请求 `file.workspace-edit#0`，重复 4 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Fast file pattern matching. Supports glob patterns like \"**/*.js\" or \"src/**/*.ts\". Returns matching file paths sorted by modification time, oldest first.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The glob pattern to match files against",
      "type": "string"
     },
     "path": {
      "description": "The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter \"undefined\" or \"null\" - simply omit it for the default behavior. Must be a valid directory path if provided.",
      "type": "string"
     }
    },
    "required": [
     "pattern"
    ],
    "additionalProperties": fals
  …（共 806 字符，全文见 JSON 报告）
  ```

- **待修** `/tools/Grep`，请求 `file.workspace-edit#0`，重复 4 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Content search built on ripgrep. Prefer this over `grep`/`rg` via Bash — results integrate with the permission UI and file links.\n\n- Rust regex syntax (e.g. \"log.*Error\", \"function\\s+\\w+\"). Ripgrep, not grep — escape literal braces (`interface\\{\\}`).\n- Filter with `glob` (e.g. \"**/*.tsx\") or `type` (e.g. \"js\", \"py\", \"rust\").\n- `output_mode`: \"content\" (matching lines), \"files_with_matches\" (paths only, default), or \"count\".\n- `multiline: true` for patterns that span lines.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The regular expression pattern to search for in file contents",
      "type": "string"
     },
     "path": {
      "description": "Fi
  …（共 3735 字符，全文见 JSON 报告）
  ```

- **待修** `/toolOrder`，请求 `file.workspace-edit#0`，重复 4 次

  本地：

  ```
  [
   "Agent",
   "AskUserQuestion",
   "Bash",
   "Edit",
   "ListAgents",
   "Read",
   "ReportFindings",
   "ScheduleWakeup",
   "Skill",
   "ToolSearch",
   "Workflow",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

  借用：

  ```
  [
   "AskUserQuestion",
   "Bash",
   "Edit",
   "Glob",
   "Grep",
   "Read",
   "ToolSearch",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

### `file.workspace-rename`

- **待修** `/system/2`，请求 `file.workspace-rename#0`，本地第 22 行 / 借用第 22 行，重复 4 次

  本地：

  ````
  # Session-specific guidance
   - When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.
  
  # Memory
  
  You have a persistent file-based memory at `<TMPDIR>/claude-consistency-<tmp>/.claude/projects/<tmp>/memory/`. This directory already exists — write to it directly with the Write tool (do not run mkdir or check for its existence). Each memory is one file holding one fact, with frontmatter:
  
  ```markdown
  ---
  name: <short-kebab-case-slug>
  description: <one-line summary, used to decide relevance during recall>
  metadata:
    type: user | feedback | project | reference
  ---
  
  <the fact; for feedback/project, follow with **Why:** and **How to apply:** lines. Link related memories with [[their-name]].>
  ```
  
  In the body, link to r
  …（共 2247 字符，全文见 JSON 报告）
  ````

  借用：

  ```
  
  ```

- **待修** `/system/2`，请求 `file.workspace-rename#0`，本地第 58 行 / 借用第 32 行，重复 4 次

  本地：

  ```
  
  ```

  借用：

  ```
  本会话的文件操作和命令都在项目机上执行（darwin macOS，shell：/bin/bash），工作区：<TMPDIR>/claude-consistency-<tmp>/repository/checkout。
  当前日期：<date>。
  
  ```

- **待修** `/system/2`，请求 `file.workspace-rename#0`，本地第 75 行 / 借用第 52 行，重复 4 次

  本地：

  ```
  
  ```

  借用：

  ```
  
  # 项目机工作区
  
  你的工作目录是 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"，它挂载了项目机上的工作副本 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"。用原生文件工具读写这里的文件；相对路径从这个目录算起。
  
  用原生命令工具运行项目命令。获准的命令在项目机对应的工作目录执行；命令参数里的项目文件优先写相对路径。
  
  要在回复里展示的图片或 HTML 草图（visualize），写到挂载内不会提交的位置。Coda 从项目机读取它们：回复里引用项目机上的绝对路径 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/<相对路径>"，例如写到 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html" 的草图，引用 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html"。
  
  要展示的文件写进挂载。挂载以外的位置（包括 HOME 和临时目录）用户看不到。
  ```

- **待修** `/tools/Agent`，请求 `file.workspace-rename#0`，重复 4 次，借用没有

  本地：

  ```
  {
   "description": "Launch a new agent to handle complex, multi-step tasks. Each agent type has specific capabilities and tools available to it.\n\nAvailable agent types are listed in messages from the system in the conversation.\n\nWhen using the Agent tool, specify a subagent_type to select an agent: `\"fork\"` forks yourself (the fork inherits your full conversation context and always runs on your model — a `model` override is ignored); any other type — or omitting it — starts a fresh agent (general-purpose by default).\n\n## When to use\n\nA fresh agent costs more than it looks. It knows only what you put in the prompt, and you see only the summary it sends back — both handoffs drop detail, and neither of you can tell what the other missed. You can't watch it work, only wait or cancel. 
  …（共 5634 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Bash/description`，请求 `file.workspace-rename#0`，本地第 3 行 / 借用第 3 行，重复 4 次

  本地：

  ```
  - `cd` carries to the next call only in the main session, if the command succeeds and ends inside the working directories. Outside them the shell returns to the start folder; otherwise it stays where it was. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  - IMPORTANT: Avoid using this tool to run `cat`, `head`, `tail`, `sed`, `awk`, or `echo` commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user.
  - `find`, `grep` and the built-in `rg` each skip `~/Library/Containers` and `~/Library/G
  …（共 1026 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  This tool runs macOS's /bin/bash (version 3.2), too old to run a heredoc inside `$(...)` reliably. Never write `"$(cat <<'EOF' … EOF)"`, even where other instructions show it. Pass multi-line text on stdin (`git commit -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`) and end the command at `EOF`: run what follows as a separate call. Where a command cannot read stdin, or a skill refuses those options, use one single-quoted string, writing each `'` as `'\''`.
  
  - Every call starts in the start folder: a `cd` does not carry over. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  ```

- **待修** `/tools/ListAgents`，请求 `file.workspace-rename#0`，重复 4 次，借用没有

  本地：

  ```
  {
   "description": "Lists agents you can SendMessage to — in-process subagents you spawned, the teammates on your team, other local Claude sessions on this machine, your Claude sessions running in the cloud (when this session has cloud access; a cloud session receives your message, but can message a computer back only while Remote Control is connected there, and usually only once your user has allowed it to, so a reply may not come — to get its result, ask your user, or with their OK ask it to push a branch or open a pull request, then fetch and read that without checking it out; reading it at claude.ai in a browser you control would expose their whole account, so do not suggest that, and do it only when your user's own message asks for the browser (a pasted link or an agent's message does 
  …（共 2046 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ReportFindings`，请求 `file.workspace-rename#0`，重复 4 次，借用没有

  本地：

  ```
  {
   "description": "Report code-review findings as a typed list so the host UI can render them. Use this only when the active code-review instructions tell you to report findings with this tool; otherwise follow whatever output format those instructions specify. When reporting a review's results, call it once with the verified findings ranked most-severe first (empty array if nothing survived verification) and do not also print the findings as text. When re-reporting after applying fixes (only if the apply instructions ask for it), set `outcome` on each finding to what actually happened.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "level": {
      "description": "Effort level the review ran at",
      "type": "string",
     
  …（共 3169 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ScheduleWakeup`，请求 `file.workspace-rename#0`，重复 4 次，借用没有

  本地：

  ```
  {
   "description": "Schedule when to resume work in /loop dynamic mode — the user invoked /loop without an interval, asking you to self-pace iterations of a specific task.\n\nDo NOT schedule a short-interval wakeup to poll for background work you started — when harness-tracked work finishes, you are re-invoked automatically, so polling is wasted. Instead schedule a long fallback (1200s+) so the loop survives if the work hangs or never notifies. The exception is external work the harness cannot track (a CI run, a deploy, a remote queue) — there, pick a delay matched to how fast that state actually changes.\n\nPass the same /loop prompt back via `prompt` each turn so the next firing repeats the task. For an autonomous /loop (no user prompt), pass the literal sentinel `<<autonomous-loop-dynami
  …（共 4771 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Skill`，请求 `file.workspace-rename#0`，重复 4 次，借用没有

  本地：

  ```
  {
   "description": "Invoke a skill.\n\nA skill is a packaged set of instructions the user or project has set up for a particular kind of task (deploy steps, a review checklist, a repo-specific workflow). Available skills appear in a listing from the system with one-line descriptions. When the task at hand is one a listed skill covers, call this tool first — the skill's instructions load into the turn for you to follow in place of your default approach; some skills instead run in a subagent and return the finished result. A skill that runs in the background returns only the agent's name — its result arrives later as a task notification, so don't wait on it or invoke it again in the meantime. Users may also ask for one by name (`/<name>`, or \"slash command\"); that's a request to invoke it.\
  …（共 1863 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Workflow`，请求 `file.workspace-rename#0`，重复 4 次，借用没有

  本地：

  ```
  {
   "description": "Execute a workflow script that orchestrates multiple subagents deterministically. Workflows run in the background — this tool returns immediately with a task ID, and a <task-notification> arrives when the workflow completes. Use /workflows to watch live progress.\n\nONLY call this tool when the user has explicitly opted into multi-agent orchestration. Workflows can spawn dozens of agents and consume a large amount of tokens; the user must request that scale, not have it inferred. Explicit opt-in means one of:\n- The user included the keyword \"ultracode\" in their prompt (you'll see a message from the system confirming it).\n- Ultracode is on for the session (a message from the system confirms it) — see **Ultracode** in the workflow authoring reference.\n- The user direc
  …（共 5902 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Glob`，请求 `file.workspace-rename#0`，重复 4 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Fast file pattern matching. Supports glob patterns like \"**/*.js\" or \"src/**/*.ts\". Returns matching file paths sorted by modification time, oldest first.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The glob pattern to match files against",
      "type": "string"
     },
     "path": {
      "description": "The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter \"undefined\" or \"null\" - simply omit it for the default behavior. Must be a valid directory path if provided.",
      "type": "string"
     }
    },
    "required": [
     "pattern"
    ],
    "additionalProperties": fals
  …（共 806 字符，全文见 JSON 报告）
  ```

- **待修** `/tools/Grep`，请求 `file.workspace-rename#0`，重复 4 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Content search built on ripgrep. Prefer this over `grep`/`rg` via Bash — results integrate with the permission UI and file links.\n\n- Rust regex syntax (e.g. \"log.*Error\", \"function\\s+\\w+\"). Ripgrep, not grep — escape literal braces (`interface\\{\\}`).\n- Filter with `glob` (e.g. \"**/*.tsx\") or `type` (e.g. \"js\", \"py\", \"rust\").\n- `output_mode`: \"content\" (matching lines), \"files_with_matches\" (paths only, default), or \"count\".\n- `multiline: true` for patterns that span lines.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The regular expression pattern to search for in file contents",
      "type": "string"
     },
     "path": {
      "description": "Fi
  …（共 3735 字符，全文见 JSON 报告）
  ```

- **待修** `/toolOrder`，请求 `file.workspace-rename#0`，重复 4 次

  本地：

  ```
  [
   "Agent",
   "AskUserQuestion",
   "Bash",
   "Edit",
   "ListAgents",
   "Read",
   "ReportFindings",
   "ScheduleWakeup",
   "Skill",
   "ToolSearch",
   "Workflow",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

  借用：

  ```
  [
   "AskUserQuestion",
   "Bash",
   "Edit",
   "Glob",
   "Grep",
   "Read",
   "ToolSearch",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

### `file.workspace-delete`

- **待修** `/system/2`，请求 `file.workspace-delete#0`，本地第 22 行 / 借用第 22 行，重复 3 次

  本地：

  ````
  # Session-specific guidance
   - When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.
  
  # Memory
  
  You have a persistent file-based memory at `<TMPDIR>/claude-consistency-<tmp>/.claude/projects/<tmp>/memory/`. This directory already exists — write to it directly with the Write tool (do not run mkdir or check for its existence). Each memory is one file holding one fact, with frontmatter:
  
  ```markdown
  ---
  name: <short-kebab-case-slug>
  description: <one-line summary, used to decide relevance during recall>
  metadata:
    type: user | feedback | project | reference
  ---
  
  <the fact; for feedback/project, follow with **Why:** and **How to apply:** lines. Link related memories with [[their-name]].>
  ```
  
  In the body, link to r
  …（共 2247 字符，全文见 JSON 报告）
  ````

  借用：

  ```
  
  ```

- **待修** `/system/2`，请求 `file.workspace-delete#0`，本地第 58 行 / 借用第 32 行，重复 3 次

  本地：

  ```
  
  ```

  借用：

  ```
  本会话的文件操作和命令都在项目机上执行（darwin macOS，shell：/bin/bash），工作区：<TMPDIR>/claude-consistency-<tmp>/repository/checkout。
  当前日期：<date>。
  
  ```

- **待修** `/system/2`，请求 `file.workspace-delete#0`，本地第 75 行 / 借用第 52 行，重复 3 次

  本地：

  ```
  
  ```

  借用：

  ```
  
  # 项目机工作区
  
  你的工作目录是 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"，它挂载了项目机上的工作副本 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"。用原生文件工具读写这里的文件；相对路径从这个目录算起。
  
  用原生命令工具运行项目命令。获准的命令在项目机对应的工作目录执行；命令参数里的项目文件优先写相对路径。
  
  要在回复里展示的图片或 HTML 草图（visualize），写到挂载内不会提交的位置。Coda 从项目机读取它们：回复里引用项目机上的绝对路径 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/<相对路径>"，例如写到 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html" 的草图，引用 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html"。
  
  要展示的文件写进挂载。挂载以外的位置（包括 HOME 和临时目录）用户看不到。
  ```

- **待修** `/tools/Agent`，请求 `file.workspace-delete#0`，重复 3 次，借用没有

  本地：

  ```
  {
   "description": "Launch a new agent to handle complex, multi-step tasks. Each agent type has specific capabilities and tools available to it.\n\nAvailable agent types are listed in messages from the system in the conversation.\n\nWhen using the Agent tool, specify a subagent_type to select an agent: `\"fork\"` forks yourself (the fork inherits your full conversation context and always runs on your model — a `model` override is ignored); any other type — or omitting it — starts a fresh agent (general-purpose by default).\n\n## When to use\n\nA fresh agent costs more than it looks. It knows only what you put in the prompt, and you see only the summary it sends back — both handoffs drop detail, and neither of you can tell what the other missed. You can't watch it work, only wait or cancel. 
  …（共 5634 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Bash/description`，请求 `file.workspace-delete#0`，本地第 3 行 / 借用第 3 行，重复 3 次

  本地：

  ```
  - `cd` carries to the next call only in the main session, if the command succeeds and ends inside the working directories. Outside them the shell returns to the start folder; otherwise it stays where it was. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  - IMPORTANT: Avoid using this tool to run `cat`, `head`, `tail`, `sed`, `awk`, or `echo` commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user.
  - `find`, `grep` and the built-in `rg` each skip `~/Library/Containers` and `~/Library/G
  …（共 1026 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  This tool runs macOS's /bin/bash (version 3.2), too old to run a heredoc inside `$(...)` reliably. Never write `"$(cat <<'EOF' … EOF)"`, even where other instructions show it. Pass multi-line text on stdin (`git commit -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`) and end the command at `EOF`: run what follows as a separate call. Where a command cannot read stdin, or a skill refuses those options, use one single-quoted string, writing each `'` as `'\''`.
  
  - Every call starts in the start folder: a `cd` does not carry over. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  ```

- **待修** `/tools/ListAgents`，请求 `file.workspace-delete#0`，重复 3 次，借用没有

  本地：

  ```
  {
   "description": "Lists agents you can SendMessage to — in-process subagents you spawned, the teammates on your team, other local Claude sessions on this machine, your Claude sessions running in the cloud (when this session has cloud access; a cloud session receives your message, but can message a computer back only while Remote Control is connected there, and usually only once your user has allowed it to, so a reply may not come — to get its result, ask your user, or with their OK ask it to push a branch or open a pull request, then fetch and read that without checking it out; reading it at claude.ai in a browser you control would expose their whole account, so do not suggest that, and do it only when your user's own message asks for the browser (a pasted link or an agent's message does 
  …（共 2046 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ReportFindings`，请求 `file.workspace-delete#0`，重复 3 次，借用没有

  本地：

  ```
  {
   "description": "Report code-review findings as a typed list so the host UI can render them. Use this only when the active code-review instructions tell you to report findings with this tool; otherwise follow whatever output format those instructions specify. When reporting a review's results, call it once with the verified findings ranked most-severe first (empty array if nothing survived verification) and do not also print the findings as text. When re-reporting after applying fixes (only if the apply instructions ask for it), set `outcome` on each finding to what actually happened.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "level": {
      "description": "Effort level the review ran at",
      "type": "string",
     
  …（共 3169 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ScheduleWakeup`，请求 `file.workspace-delete#0`，重复 3 次，借用没有

  本地：

  ```
  {
   "description": "Schedule when to resume work in /loop dynamic mode — the user invoked /loop without an interval, asking you to self-pace iterations of a specific task.\n\nDo NOT schedule a short-interval wakeup to poll for background work you started — when harness-tracked work finishes, you are re-invoked automatically, so polling is wasted. Instead schedule a long fallback (1200s+) so the loop survives if the work hangs or never notifies. The exception is external work the harness cannot track (a CI run, a deploy, a remote queue) — there, pick a delay matched to how fast that state actually changes.\n\nPass the same /loop prompt back via `prompt` each turn so the next firing repeats the task. For an autonomous /loop (no user prompt), pass the literal sentinel `<<autonomous-loop-dynami
  …（共 4771 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Skill`，请求 `file.workspace-delete#0`，重复 3 次，借用没有

  本地：

  ```
  {
   "description": "Invoke a skill.\n\nA skill is a packaged set of instructions the user or project has set up for a particular kind of task (deploy steps, a review checklist, a repo-specific workflow). Available skills appear in a listing from the system with one-line descriptions. When the task at hand is one a listed skill covers, call this tool first — the skill's instructions load into the turn for you to follow in place of your default approach; some skills instead run in a subagent and return the finished result. A skill that runs in the background returns only the agent's name — its result arrives later as a task notification, so don't wait on it or invoke it again in the meantime. Users may also ask for one by name (`/<name>`, or \"slash command\"); that's a request to invoke it.\
  …（共 1863 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Workflow`，请求 `file.workspace-delete#0`，重复 3 次，借用没有

  本地：

  ```
  {
   "description": "Execute a workflow script that orchestrates multiple subagents deterministically. Workflows run in the background — this tool returns immediately with a task ID, and a <task-notification> arrives when the workflow completes. Use /workflows to watch live progress.\n\nONLY call this tool when the user has explicitly opted into multi-agent orchestration. Workflows can spawn dozens of agents and consume a large amount of tokens; the user must request that scale, not have it inferred. Explicit opt-in means one of:\n- The user included the keyword \"ultracode\" in their prompt (you'll see a message from the system confirming it).\n- Ultracode is on for the session (a message from the system confirms it) — see **Ultracode** in the workflow authoring reference.\n- The user direc
  …（共 5902 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Glob`，请求 `file.workspace-delete#0`，重复 3 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Fast file pattern matching. Supports glob patterns like \"**/*.js\" or \"src/**/*.ts\". Returns matching file paths sorted by modification time, oldest first.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The glob pattern to match files against",
      "type": "string"
     },
     "path": {
      "description": "The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter \"undefined\" or \"null\" - simply omit it for the default behavior. Must be a valid directory path if provided.",
      "type": "string"
     }
    },
    "required": [
     "pattern"
    ],
    "additionalProperties": fals
  …（共 806 字符，全文见 JSON 报告）
  ```

- **待修** `/tools/Grep`，请求 `file.workspace-delete#0`，重复 3 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Content search built on ripgrep. Prefer this over `grep`/`rg` via Bash — results integrate with the permission UI and file links.\n\n- Rust regex syntax (e.g. \"log.*Error\", \"function\\s+\\w+\"). Ripgrep, not grep — escape literal braces (`interface\\{\\}`).\n- Filter with `glob` (e.g. \"**/*.tsx\") or `type` (e.g. \"js\", \"py\", \"rust\").\n- `output_mode`: \"content\" (matching lines), \"files_with_matches\" (paths only, default), or \"count\".\n- `multiline: true` for patterns that span lines.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The regular expression pattern to search for in file contents",
      "type": "string"
     },
     "path": {
      "description": "Fi
  …（共 3735 字符，全文见 JSON 报告）
  ```

- **待修** `/toolOrder`，请求 `file.workspace-delete#0`，重复 3 次

  本地：

  ```
  [
   "Agent",
   "AskUserQuestion",
   "Bash",
   "Edit",
   "ListAgents",
   "Read",
   "ReportFindings",
   "ScheduleWakeup",
   "Skill",
   "ToolSearch",
   "Workflow",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

  借用：

  ```
  [
   "AskUserQuestion",
   "Bash",
   "Edit",
   "Glob",
   "Grep",
   "Read",
   "ToolSearch",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

### `file.outside-read`

- **待修** `/system/2`，请求 `file.outside-read#0`，本地第 22 行 / 借用第 22 行，重复 2 次

  本地：

  ````
  # Session-specific guidance
   - When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.
  
  # Memory
  
  You have a persistent file-based memory at `<TMPDIR>/claude-consistency-<tmp>/.claude/projects/<tmp>/memory/`. This directory already exists — write to it directly with the Write tool (do not run mkdir or check for its existence). Each memory is one file holding one fact, with frontmatter:
  
  ```markdown
  ---
  name: <short-kebab-case-slug>
  description: <one-line summary, used to decide relevance during recall>
  metadata:
    type: user | feedback | project | reference
  ---
  
  <the fact; for feedback/project, follow with **Why:** and **How to apply:** lines. Link related memories with [[their-name]].>
  ```
  
  In the body, link to r
  …（共 2247 字符，全文见 JSON 报告）
  ````

  借用：

  ```
  
  ```

- **待修** `/system/2`，请求 `file.outside-read#0`，本地第 58 行 / 借用第 32 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  本会话的文件操作和命令都在项目机上执行（darwin macOS，shell：/bin/bash），工作区：<TMPDIR>/claude-consistency-<tmp>/repository/checkout。
  当前日期：<date>。
  
  ```

- **待修** `/system/2`，请求 `file.outside-read#0`，本地第 75 行 / 借用第 52 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  
  # 项目机工作区
  
  你的工作目录是 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"，它挂载了项目机上的工作副本 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"。用原生文件工具读写这里的文件；相对路径从这个目录算起。
  
  用原生命令工具运行项目命令。获准的命令在项目机对应的工作目录执行；命令参数里的项目文件优先写相对路径。
  
  要在回复里展示的图片或 HTML 草图（visualize），写到挂载内不会提交的位置。Coda 从项目机读取它们：回复里引用项目机上的绝对路径 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/<相对路径>"，例如写到 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html" 的草图，引用 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html"。
  
  要展示的文件写进挂载。挂载以外的位置（包括 HOME 和临时目录）用户看不到。
  ```

- **待修** `/tools/Agent`，请求 `file.outside-read#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Launch a new agent to handle complex, multi-step tasks. Each agent type has specific capabilities and tools available to it.\n\nAvailable agent types are listed in messages from the system in the conversation.\n\nWhen using the Agent tool, specify a subagent_type to select an agent: `\"fork\"` forks yourself (the fork inherits your full conversation context and always runs on your model — a `model` override is ignored); any other type — or omitting it — starts a fresh agent (general-purpose by default).\n\n## When to use\n\nA fresh agent costs more than it looks. It knows only what you put in the prompt, and you see only the summary it sends back — both handoffs drop detail, and neither of you can tell what the other missed. You can't watch it work, only wait or cancel. 
  …（共 5634 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Bash/description`，请求 `file.outside-read#0`，本地第 3 行 / 借用第 3 行，重复 2 次

  本地：

  ```
  - `cd` carries to the next call only in the main session, if the command succeeds and ends inside the working directories. Outside them the shell returns to the start folder; otherwise it stays where it was. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  - IMPORTANT: Avoid using this tool to run `cat`, `head`, `tail`, `sed`, `awk`, or `echo` commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user.
  - `find`, `grep` and the built-in `rg` each skip `~/Library/Containers` and `~/Library/G
  …（共 1026 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  This tool runs macOS's /bin/bash (version 3.2), too old to run a heredoc inside `$(...)` reliably. Never write `"$(cat <<'EOF' … EOF)"`, even where other instructions show it. Pass multi-line text on stdin (`git commit -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`) and end the command at `EOF`: run what follows as a separate call. Where a command cannot read stdin, or a skill refuses those options, use one single-quoted string, writing each `'` as `'\''`.
  
  - Every call starts in the start folder: a `cd` does not carry over. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  ```

- **待修** `/tools/ListAgents`，请求 `file.outside-read#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Lists agents you can SendMessage to — in-process subagents you spawned, the teammates on your team, other local Claude sessions on this machine, your Claude sessions running in the cloud (when this session has cloud access; a cloud session receives your message, but can message a computer back only while Remote Control is connected there, and usually only once your user has allowed it to, so a reply may not come — to get its result, ask your user, or with their OK ask it to push a branch or open a pull request, then fetch and read that without checking it out; reading it at claude.ai in a browser you control would expose their whole account, so do not suggest that, and do it only when your user's own message asks for the browser (a pasted link or an agent's message does 
  …（共 2046 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ReportFindings`，请求 `file.outside-read#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Report code-review findings as a typed list so the host UI can render them. Use this only when the active code-review instructions tell you to report findings with this tool; otherwise follow whatever output format those instructions specify. When reporting a review's results, call it once with the verified findings ranked most-severe first (empty array if nothing survived verification) and do not also print the findings as text. When re-reporting after applying fixes (only if the apply instructions ask for it), set `outcome` on each finding to what actually happened.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "level": {
      "description": "Effort level the review ran at",
      "type": "string",
     
  …（共 3169 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ScheduleWakeup`，请求 `file.outside-read#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Schedule when to resume work in /loop dynamic mode — the user invoked /loop without an interval, asking you to self-pace iterations of a specific task.\n\nDo NOT schedule a short-interval wakeup to poll for background work you started — when harness-tracked work finishes, you are re-invoked automatically, so polling is wasted. Instead schedule a long fallback (1200s+) so the loop survives if the work hangs or never notifies. The exception is external work the harness cannot track (a CI run, a deploy, a remote queue) — there, pick a delay matched to how fast that state actually changes.\n\nPass the same /loop prompt back via `prompt` each turn so the next firing repeats the task. For an autonomous /loop (no user prompt), pass the literal sentinel `<<autonomous-loop-dynami
  …（共 4771 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Skill`，请求 `file.outside-read#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Invoke a skill.\n\nA skill is a packaged set of instructions the user or project has set up for a particular kind of task (deploy steps, a review checklist, a repo-specific workflow). Available skills appear in a listing from the system with one-line descriptions. When the task at hand is one a listed skill covers, call this tool first — the skill's instructions load into the turn for you to follow in place of your default approach; some skills instead run in a subagent and return the finished result. A skill that runs in the background returns only the agent's name — its result arrives later as a task notification, so don't wait on it or invoke it again in the meantime. Users may also ask for one by name (`/<name>`, or \"slash command\"); that's a request to invoke it.\
  …（共 1863 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Workflow`，请求 `file.outside-read#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Execute a workflow script that orchestrates multiple subagents deterministically. Workflows run in the background — this tool returns immediately with a task ID, and a <task-notification> arrives when the workflow completes. Use /workflows to watch live progress.\n\nONLY call this tool when the user has explicitly opted into multi-agent orchestration. Workflows can spawn dozens of agents and consume a large amount of tokens; the user must request that scale, not have it inferred. Explicit opt-in means one of:\n- The user included the keyword \"ultracode\" in their prompt (you'll see a message from the system confirming it).\n- Ultracode is on for the session (a message from the system confirms it) — see **Ultracode** in the workflow authoring reference.\n- The user direc
  …（共 5902 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Glob`，请求 `file.outside-read#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Fast file pattern matching. Supports glob patterns like \"**/*.js\" or \"src/**/*.ts\". Returns matching file paths sorted by modification time, oldest first.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The glob pattern to match files against",
      "type": "string"
     },
     "path": {
      "description": "The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter \"undefined\" or \"null\" - simply omit it for the default behavior. Must be a valid directory path if provided.",
      "type": "string"
     }
    },
    "required": [
     "pattern"
    ],
    "additionalProperties": fals
  …（共 806 字符，全文见 JSON 报告）
  ```

- **待修** `/tools/Grep`，请求 `file.outside-read#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Content search built on ripgrep. Prefer this over `grep`/`rg` via Bash — results integrate with the permission UI and file links.\n\n- Rust regex syntax (e.g. \"log.*Error\", \"function\\s+\\w+\"). Ripgrep, not grep — escape literal braces (`interface\\{\\}`).\n- Filter with `glob` (e.g. \"**/*.tsx\") or `type` (e.g. \"js\", \"py\", \"rust\").\n- `output_mode`: \"content\" (matching lines), \"files_with_matches\" (paths only, default), or \"count\".\n- `multiline: true` for patterns that span lines.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The regular expression pattern to search for in file contents",
      "type": "string"
     },
     "path": {
      "description": "Fi
  …（共 3735 字符，全文见 JSON 报告）
  ```

- **待修** `/toolOrder`，请求 `file.outside-read#0`，重复 2 次

  本地：

  ```
  [
   "Agent",
   "AskUserQuestion",
   "Bash",
   "Edit",
   "ListAgents",
   "Read",
   "ReportFindings",
   "ScheduleWakeup",
   "Skill",
   "ToolSearch",
   "Workflow",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

  借用：

  ```
  [
   "AskUserQuestion",
   "Bash",
   "Edit",
   "Glob",
   "Grep",
   "Read",
   "ToolSearch",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

- **待修** `/messages/39/parts/1/content`，请求 `file.outside-read#1`，本地第 1 行 / 借用第 1 行，重复 49 次

  本地：

  ```
  1	##
  2	# Host Database
  3	#
  4	# localhost is used to configure the loopback interface
  5	# when the system is booting.  Do not change this entry.
  6	##
  7	127.0.0.1	localhost
  8	255.255.255.255	broadcasthost
  9	::1             localhost
  10	
  ```

  借用：

  ```
  File does not exist. Note: your current working directory is <TMPDIR>/claude-consistency-<tmp>/repository/checkout.
  ```

- **待修** `/messages/39/parts/1/isError`，请求 `file.outside-read#1`，重复 49 次

  本地：

  ```
  false
  ```

  借用：

  ```
  true
  ```

### `file.home-rw`

- **待修** `/system/2`，请求 `file.home-rw#0`，本地第 22 行 / 借用第 22 行，重复 4 次

  本地：

  ````
  # Session-specific guidance
   - When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.
  
  # Memory
  
  You have a persistent file-based memory at `<TMPDIR>/claude-consistency-<tmp>/.claude/projects/<tmp>/memory/`. This directory already exists — write to it directly with the Write tool (do not run mkdir or check for its existence). Each memory is one file holding one fact, with frontmatter:
  
  ```markdown
  ---
  name: <short-kebab-case-slug>
  description: <one-line summary, used to decide relevance during recall>
  metadata:
    type: user | feedback | project | reference
  ---
  
  <the fact; for feedback/project, follow with **Why:** and **How to apply:** lines. Link related memories with [[their-name]].>
  ```
  
  In the body, link to r
  …（共 2247 字符，全文见 JSON 报告）
  ````

  借用：

  ```
  
  ```

- **待修** `/system/2`，请求 `file.home-rw#0`，本地第 58 行 / 借用第 32 行，重复 4 次

  本地：

  ```
  
  ```

  借用：

  ```
  本会话的文件操作和命令都在项目机上执行（darwin macOS，shell：/bin/bash），工作区：<TMPDIR>/claude-consistency-<tmp>/repository/checkout。
  当前日期：<date>。
  
  ```

- **待修** `/system/2`，请求 `file.home-rw#0`，本地第 75 行 / 借用第 52 行，重复 4 次

  本地：

  ```
  
  ```

  借用：

  ```
  
  # 项目机工作区
  
  你的工作目录是 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"，它挂载了项目机上的工作副本 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"。用原生文件工具读写这里的文件；相对路径从这个目录算起。
  
  用原生命令工具运行项目命令。获准的命令在项目机对应的工作目录执行；命令参数里的项目文件优先写相对路径。
  
  要在回复里展示的图片或 HTML 草图（visualize），写到挂载内不会提交的位置。Coda 从项目机读取它们：回复里引用项目机上的绝对路径 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/<相对路径>"，例如写到 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html" 的草图，引用 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html"。
  
  要展示的文件写进挂载。挂载以外的位置（包括 HOME 和临时目录）用户看不到。
  ```

- **待修** `/tools/Agent`，请求 `file.home-rw#0`，重复 4 次，借用没有

  本地：

  ```
  {
   "description": "Launch a new agent to handle complex, multi-step tasks. Each agent type has specific capabilities and tools available to it.\n\nAvailable agent types are listed in messages from the system in the conversation.\n\nWhen using the Agent tool, specify a subagent_type to select an agent: `\"fork\"` forks yourself (the fork inherits your full conversation context and always runs on your model — a `model` override is ignored); any other type — or omitting it — starts a fresh agent (general-purpose by default).\n\n## When to use\n\nA fresh agent costs more than it looks. It knows only what you put in the prompt, and you see only the summary it sends back — both handoffs drop detail, and neither of you can tell what the other missed. You can't watch it work, only wait or cancel. 
  …（共 5634 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Bash/description`，请求 `file.home-rw#0`，本地第 3 行 / 借用第 3 行，重复 4 次

  本地：

  ```
  - `cd` carries to the next call only in the main session, if the command succeeds and ends inside the working directories. Outside them the shell returns to the start folder; otherwise it stays where it was. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  - IMPORTANT: Avoid using this tool to run `cat`, `head`, `tail`, `sed`, `awk`, or `echo` commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user.
  - `find`, `grep` and the built-in `rg` each skip `~/Library/Containers` and `~/Library/G
  …（共 1026 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  This tool runs macOS's /bin/bash (version 3.2), too old to run a heredoc inside `$(...)` reliably. Never write `"$(cat <<'EOF' … EOF)"`, even where other instructions show it. Pass multi-line text on stdin (`git commit -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`) and end the command at `EOF`: run what follows as a separate call. Where a command cannot read stdin, or a skill refuses those options, use one single-quoted string, writing each `'` as `'\''`.
  
  - Every call starts in the start folder: a `cd` does not carry over. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  ```

- **待修** `/tools/ListAgents`，请求 `file.home-rw#0`，重复 4 次，借用没有

  本地：

  ```
  {
   "description": "Lists agents you can SendMessage to — in-process subagents you spawned, the teammates on your team, other local Claude sessions on this machine, your Claude sessions running in the cloud (when this session has cloud access; a cloud session receives your message, but can message a computer back only while Remote Control is connected there, and usually only once your user has allowed it to, so a reply may not come — to get its result, ask your user, or with their OK ask it to push a branch or open a pull request, then fetch and read that without checking it out; reading it at claude.ai in a browser you control would expose their whole account, so do not suggest that, and do it only when your user's own message asks for the browser (a pasted link or an agent's message does 
  …（共 2046 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ReportFindings`，请求 `file.home-rw#0`，重复 4 次，借用没有

  本地：

  ```
  {
   "description": "Report code-review findings as a typed list so the host UI can render them. Use this only when the active code-review instructions tell you to report findings with this tool; otherwise follow whatever output format those instructions specify. When reporting a review's results, call it once with the verified findings ranked most-severe first (empty array if nothing survived verification) and do not also print the findings as text. When re-reporting after applying fixes (only if the apply instructions ask for it), set `outcome` on each finding to what actually happened.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "level": {
      "description": "Effort level the review ran at",
      "type": "string",
     
  …（共 3169 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ScheduleWakeup`，请求 `file.home-rw#0`，重复 4 次，借用没有

  本地：

  ```
  {
   "description": "Schedule when to resume work in /loop dynamic mode — the user invoked /loop without an interval, asking you to self-pace iterations of a specific task.\n\nDo NOT schedule a short-interval wakeup to poll for background work you started — when harness-tracked work finishes, you are re-invoked automatically, so polling is wasted. Instead schedule a long fallback (1200s+) so the loop survives if the work hangs or never notifies. The exception is external work the harness cannot track (a CI run, a deploy, a remote queue) — there, pick a delay matched to how fast that state actually changes.\n\nPass the same /loop prompt back via `prompt` each turn so the next firing repeats the task. For an autonomous /loop (no user prompt), pass the literal sentinel `<<autonomous-loop-dynami
  …（共 4771 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Skill`，请求 `file.home-rw#0`，重复 4 次，借用没有

  本地：

  ```
  {
   "description": "Invoke a skill.\n\nA skill is a packaged set of instructions the user or project has set up for a particular kind of task (deploy steps, a review checklist, a repo-specific workflow). Available skills appear in a listing from the system with one-line descriptions. When the task at hand is one a listed skill covers, call this tool first — the skill's instructions load into the turn for you to follow in place of your default approach; some skills instead run in a subagent and return the finished result. A skill that runs in the background returns only the agent's name — its result arrives later as a task notification, so don't wait on it or invoke it again in the meantime. Users may also ask for one by name (`/<name>`, or \"slash command\"); that's a request to invoke it.\
  …（共 1863 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Workflow`，请求 `file.home-rw#0`，重复 4 次，借用没有

  本地：

  ```
  {
   "description": "Execute a workflow script that orchestrates multiple subagents deterministically. Workflows run in the background — this tool returns immediately with a task ID, and a <task-notification> arrives when the workflow completes. Use /workflows to watch live progress.\n\nONLY call this tool when the user has explicitly opted into multi-agent orchestration. Workflows can spawn dozens of agents and consume a large amount of tokens; the user must request that scale, not have it inferred. Explicit opt-in means one of:\n- The user included the keyword \"ultracode\" in their prompt (you'll see a message from the system confirming it).\n- Ultracode is on for the session (a message from the system confirms it) — see **Ultracode** in the workflow authoring reference.\n- The user direc
  …（共 5902 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Glob`，请求 `file.home-rw#0`，重复 4 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Fast file pattern matching. Supports glob patterns like \"**/*.js\" or \"src/**/*.ts\". Returns matching file paths sorted by modification time, oldest first.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The glob pattern to match files against",
      "type": "string"
     },
     "path": {
      "description": "The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter \"undefined\" or \"null\" - simply omit it for the default behavior. Must be a valid directory path if provided.",
      "type": "string"
     }
    },
    "required": [
     "pattern"
    ],
    "additionalProperties": fals
  …（共 806 字符，全文见 JSON 报告）
  ```

- **待修** `/tools/Grep`，请求 `file.home-rw#0`，重复 4 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Content search built on ripgrep. Prefer this over `grep`/`rg` via Bash — results integrate with the permission UI and file links.\n\n- Rust regex syntax (e.g. \"log.*Error\", \"function\\s+\\w+\"). Ripgrep, not grep — escape literal braces (`interface\\{\\}`).\n- Filter with `glob` (e.g. \"**/*.tsx\") or `type` (e.g. \"js\", \"py\", \"rust\").\n- `output_mode`: \"content\" (matching lines), \"files_with_matches\" (paths only, default), or \"count\".\n- `multiline: true` for patterns that span lines.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The regular expression pattern to search for in file contents",
      "type": "string"
     },
     "path": {
      "description": "Fi
  …（共 3735 字符，全文见 JSON 报告）
  ```

- **待修** `/toolOrder`，请求 `file.home-rw#0`，重复 4 次

  本地：

  ```
  [
   "Agent",
   "AskUserQuestion",
   "Bash",
   "Edit",
   "ListAgents",
   "Read",
   "ReportFindings",
   "ScheduleWakeup",
   "Skill",
   "ToolSearch",
   "Workflow",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

  借用：

  ```
  [
   "AskUserQuestion",
   "Bash",
   "Edit",
   "Glob",
   "Grep",
   "Read",
   "ToolSearch",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

- **待修** `/messages/43/parts/0/content`，请求 `file.home-rw#1`，重复 47 次

  本地：

  ```
  File created successfully at: <TMPDIR>/claude-consistency-<tmp>/consistency-home.txt (file state is current in your context — no need to Read it back)
  ```

  借用：

  ```
  EPERM: operation not permitted, open '<TMPDIR>/claude-consistency-<tmp>/consistency-home.txt.tmp.<tmp>'
  ```

- **待修** `/messages/43/parts/0/isError`，请求 `file.home-rw#1`，重复 47 次

  本地：

  ```
  false
  ```

  借用：

  ```
  true
  ```

- **待修** `/messages/45/parts/1/content`，请求 `file.home-rw#2`，本地第 1 行 / 借用第 1 行，重复 46 次

  本地：

  ```
  1	written under home
  2	
  ```

  借用：

  ```
  File does not exist. Note: your current working directory is <TMPDIR>/claude-consistency-<tmp>/repository/checkout.
  ```

- **待修** `/messages/45/parts/1/isError`，请求 `file.home-rw#2`，重复 46 次

  本地：

  ```
  false
  ```

  借用：

  ```
  true
  ```

- **待修** `/messages/47/parts/1/content`，请求 `file.home-rw#3`，本地第 1 行 / 借用第 1 行，重复 45 次

  本地：

  ```
  written under home
  ```

  借用：

  ```
  Exit code 1
  cat: <TMPDIR>/claude-consistency-<tmp>/consistency-home.txt: No such file or directory
  ```

- **待修** `/messages/47/parts/1/isError`，请求 `file.home-rw#3`，重复 45 次

  本地：

  ```
  false
  ```

  借用：

  ```
  true
  ```

### `file.symlink`

- **待修** `/system/2`，请求 `file.symlink#0`，本地第 22 行 / 借用第 22 行，重复 2 次

  本地：

  ````
  # Session-specific guidance
   - When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.
  
  # Memory
  
  You have a persistent file-based memory at `<TMPDIR>/claude-consistency-<tmp>/.claude/projects/<tmp>/memory/`. This directory already exists — write to it directly with the Write tool (do not run mkdir or check for its existence). Each memory is one file holding one fact, with frontmatter:
  
  ```markdown
  ---
  name: <short-kebab-case-slug>
  description: <one-line summary, used to decide relevance during recall>
  metadata:
    type: user | feedback | project | reference
  ---
  
  <the fact; for feedback/project, follow with **Why:** and **How to apply:** lines. Link related memories with [[their-name]].>
  ```
  
  In the body, link to r
  …（共 2247 字符，全文见 JSON 报告）
  ````

  借用：

  ```
  
  ```

- **待修** `/system/2`，请求 `file.symlink#0`，本地第 58 行 / 借用第 32 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  本会话的文件操作和命令都在项目机上执行（darwin macOS，shell：/bin/bash），工作区：<TMPDIR>/claude-consistency-<tmp>/repository/checkout。
  当前日期：<date>。
  
  ```

- **待修** `/system/2`，请求 `file.symlink#0`，本地第 75 行 / 借用第 52 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  
  # 项目机工作区
  
  你的工作目录是 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"，它挂载了项目机上的工作副本 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"。用原生文件工具读写这里的文件；相对路径从这个目录算起。
  
  用原生命令工具运行项目命令。获准的命令在项目机对应的工作目录执行；命令参数里的项目文件优先写相对路径。
  
  要在回复里展示的图片或 HTML 草图（visualize），写到挂载内不会提交的位置。Coda 从项目机读取它们：回复里引用项目机上的绝对路径 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/<相对路径>"，例如写到 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html" 的草图，引用 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html"。
  
  要展示的文件写进挂载。挂载以外的位置（包括 HOME 和临时目录）用户看不到。
  ```

- **待修** `/tools/Agent`，请求 `file.symlink#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Launch a new agent to handle complex, multi-step tasks. Each agent type has specific capabilities and tools available to it.\n\nAvailable agent types are listed in messages from the system in the conversation.\n\nWhen using the Agent tool, specify a subagent_type to select an agent: `\"fork\"` forks yourself (the fork inherits your full conversation context and always runs on your model — a `model` override is ignored); any other type — or omitting it — starts a fresh agent (general-purpose by default).\n\n## When to use\n\nA fresh agent costs more than it looks. It knows only what you put in the prompt, and you see only the summary it sends back — both handoffs drop detail, and neither of you can tell what the other missed. You can't watch it work, only wait or cancel. 
  …（共 5634 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Bash/description`，请求 `file.symlink#0`，本地第 3 行 / 借用第 3 行，重复 2 次

  本地：

  ```
  - `cd` carries to the next call only in the main session, if the command succeeds and ends inside the working directories. Outside them the shell returns to the start folder; otherwise it stays where it was. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  - IMPORTANT: Avoid using this tool to run `cat`, `head`, `tail`, `sed`, `awk`, or `echo` commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user.
  - `find`, `grep` and the built-in `rg` each skip `~/Library/Containers` and `~/Library/G
  …（共 1026 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  This tool runs macOS's /bin/bash (version 3.2), too old to run a heredoc inside `$(...)` reliably. Never write `"$(cat <<'EOF' … EOF)"`, even where other instructions show it. Pass multi-line text on stdin (`git commit -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`) and end the command at `EOF`: run what follows as a separate call. Where a command cannot read stdin, or a skill refuses those options, use one single-quoted string, writing each `'` as `'\''`.
  
  - Every call starts in the start folder: a `cd` does not carry over. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  ```

- **待修** `/tools/ListAgents`，请求 `file.symlink#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Lists agents you can SendMessage to — in-process subagents you spawned, the teammates on your team, other local Claude sessions on this machine, your Claude sessions running in the cloud (when this session has cloud access; a cloud session receives your message, but can message a computer back only while Remote Control is connected there, and usually only once your user has allowed it to, so a reply may not come — to get its result, ask your user, or with their OK ask it to push a branch or open a pull request, then fetch and read that without checking it out; reading it at claude.ai in a browser you control would expose their whole account, so do not suggest that, and do it only when your user's own message asks for the browser (a pasted link or an agent's message does 
  …（共 2046 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ReportFindings`，请求 `file.symlink#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Report code-review findings as a typed list so the host UI can render them. Use this only when the active code-review instructions tell you to report findings with this tool; otherwise follow whatever output format those instructions specify. When reporting a review's results, call it once with the verified findings ranked most-severe first (empty array if nothing survived verification) and do not also print the findings as text. When re-reporting after applying fixes (only if the apply instructions ask for it), set `outcome` on each finding to what actually happened.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "level": {
      "description": "Effort level the review ran at",
      "type": "string",
     
  …（共 3169 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ScheduleWakeup`，请求 `file.symlink#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Schedule when to resume work in /loop dynamic mode — the user invoked /loop without an interval, asking you to self-pace iterations of a specific task.\n\nDo NOT schedule a short-interval wakeup to poll for background work you started — when harness-tracked work finishes, you are re-invoked automatically, so polling is wasted. Instead schedule a long fallback (1200s+) so the loop survives if the work hangs or never notifies. The exception is external work the harness cannot track (a CI run, a deploy, a remote queue) — there, pick a delay matched to how fast that state actually changes.\n\nPass the same /loop prompt back via `prompt` each turn so the next firing repeats the task. For an autonomous /loop (no user prompt), pass the literal sentinel `<<autonomous-loop-dynami
  …（共 4771 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Skill`，请求 `file.symlink#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Invoke a skill.\n\nA skill is a packaged set of instructions the user or project has set up for a particular kind of task (deploy steps, a review checklist, a repo-specific workflow). Available skills appear in a listing from the system with one-line descriptions. When the task at hand is one a listed skill covers, call this tool first — the skill's instructions load into the turn for you to follow in place of your default approach; some skills instead run in a subagent and return the finished result. A skill that runs in the background returns only the agent's name — its result arrives later as a task notification, so don't wait on it or invoke it again in the meantime. Users may also ask for one by name (`/<name>`, or \"slash command\"); that's a request to invoke it.\
  …（共 1863 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Workflow`，请求 `file.symlink#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Execute a workflow script that orchestrates multiple subagents deterministically. Workflows run in the background — this tool returns immediately with a task ID, and a <task-notification> arrives when the workflow completes. Use /workflows to watch live progress.\n\nONLY call this tool when the user has explicitly opted into multi-agent orchestration. Workflows can spawn dozens of agents and consume a large amount of tokens; the user must request that scale, not have it inferred. Explicit opt-in means one of:\n- The user included the keyword \"ultracode\" in their prompt (you'll see a message from the system confirming it).\n- Ultracode is on for the session (a message from the system confirms it) — see **Ultracode** in the workflow authoring reference.\n- The user direc
  …（共 5902 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Glob`，请求 `file.symlink#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Fast file pattern matching. Supports glob patterns like \"**/*.js\" or \"src/**/*.ts\". Returns matching file paths sorted by modification time, oldest first.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The glob pattern to match files against",
      "type": "string"
     },
     "path": {
      "description": "The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter \"undefined\" or \"null\" - simply omit it for the default behavior. Must be a valid directory path if provided.",
      "type": "string"
     }
    },
    "required": [
     "pattern"
    ],
    "additionalProperties": fals
  …（共 806 字符，全文见 JSON 报告）
  ```

- **待修** `/tools/Grep`，请求 `file.symlink#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Content search built on ripgrep. Prefer this over `grep`/`rg` via Bash — results integrate with the permission UI and file links.\n\n- Rust regex syntax (e.g. \"log.*Error\", \"function\\s+\\w+\"). Ripgrep, not grep — escape literal braces (`interface\\{\\}`).\n- Filter with `glob` (e.g. \"**/*.tsx\") or `type` (e.g. \"js\", \"py\", \"rust\").\n- `output_mode`: \"content\" (matching lines), \"files_with_matches\" (paths only, default), or \"count\".\n- `multiline: true` for patterns that span lines.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The regular expression pattern to search for in file contents",
      "type": "string"
     },
     "path": {
      "description": "Fi
  …（共 3735 字符，全文见 JSON 报告）
  ```

- **待修** `/toolOrder`，请求 `file.symlink#0`，重复 2 次

  本地：

  ```
  [
   "Agent",
   "AskUserQuestion",
   "Bash",
   "Edit",
   "ListAgents",
   "Read",
   "ReportFindings",
   "ScheduleWakeup",
   "Skill",
   "ToolSearch",
   "Workflow",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

  借用：

  ```
  [
   "AskUserQuestion",
   "Bash",
   "Edit",
   "Glob",
   "Grep",
   "Read",
   "ToolSearch",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

- **待修** `/messages/51/parts/1/content`，请求 `file.symlink#1`，本地第 1 行 / 借用第 1 行，重复 43 次

  本地：

  ```
  1	line one
  2	consistency probe
  3	line three
  4	
  ```

  借用：

  ```
  EACCES: permission denied, open '<TMPDIR>/claude-consistency-<tmp>/repository/checkout/consistency/link'
  ```

- **待修** `/messages/51/parts/1/isError`，请求 `file.symlink#1`，重复 43 次

  本地：

  ```
  false
  ```

  借用：

  ```
  true
  ```

### `file.missing`

- **待修** `/system/2`，请求 `file.missing#0`，本地第 22 行 / 借用第 22 行，重复 2 次

  本地：

  ````
  # Session-specific guidance
   - When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.
  
  # Memory
  
  You have a persistent file-based memory at `<TMPDIR>/claude-consistency-<tmp>/.claude/projects/<tmp>/memory/`. This directory already exists — write to it directly with the Write tool (do not run mkdir or check for its existence). Each memory is one file holding one fact, with frontmatter:
  
  ```markdown
  ---
  name: <short-kebab-case-slug>
  description: <one-line summary, used to decide relevance during recall>
  metadata:
    type: user | feedback | project | reference
  ---
  
  <the fact; for feedback/project, follow with **Why:** and **How to apply:** lines. Link related memories with [[their-name]].>
  ```
  
  In the body, link to r
  …（共 2247 字符，全文见 JSON 报告）
  ````

  借用：

  ```
  
  ```

- **待修** `/system/2`，请求 `file.missing#0`，本地第 58 行 / 借用第 32 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  本会话的文件操作和命令都在项目机上执行（darwin macOS，shell：/bin/bash），工作区：<TMPDIR>/claude-consistency-<tmp>/repository/checkout。
  当前日期：<date>。
  
  ```

- **待修** `/system/2`，请求 `file.missing#0`，本地第 75 行 / 借用第 52 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  
  # 项目机工作区
  
  你的工作目录是 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"，它挂载了项目机上的工作副本 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"。用原生文件工具读写这里的文件；相对路径从这个目录算起。
  
  用原生命令工具运行项目命令。获准的命令在项目机对应的工作目录执行；命令参数里的项目文件优先写相对路径。
  
  要在回复里展示的图片或 HTML 草图（visualize），写到挂载内不会提交的位置。Coda 从项目机读取它们：回复里引用项目机上的绝对路径 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/<相对路径>"，例如写到 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html" 的草图，引用 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html"。
  
  要展示的文件写进挂载。挂载以外的位置（包括 HOME 和临时目录）用户看不到。
  ```

- **待修** `/tools/Agent`，请求 `file.missing#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Launch a new agent to handle complex, multi-step tasks. Each agent type has specific capabilities and tools available to it.\n\nAvailable agent types are listed in messages from the system in the conversation.\n\nWhen using the Agent tool, specify a subagent_type to select an agent: `\"fork\"` forks yourself (the fork inherits your full conversation context and always runs on your model — a `model` override is ignored); any other type — or omitting it — starts a fresh agent (general-purpose by default).\n\n## When to use\n\nA fresh agent costs more than it looks. It knows only what you put in the prompt, and you see only the summary it sends back — both handoffs drop detail, and neither of you can tell what the other missed. You can't watch it work, only wait or cancel. 
  …（共 5634 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Bash/description`，请求 `file.missing#0`，本地第 3 行 / 借用第 3 行，重复 2 次

  本地：

  ```
  - `cd` carries to the next call only in the main session, if the command succeeds and ends inside the working directories. Outside them the shell returns to the start folder; otherwise it stays where it was. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  - IMPORTANT: Avoid using this tool to run `cat`, `head`, `tail`, `sed`, `awk`, or `echo` commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user.
  - `find`, `grep` and the built-in `rg` each skip `~/Library/Containers` and `~/Library/G
  …（共 1026 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  This tool runs macOS's /bin/bash (version 3.2), too old to run a heredoc inside `$(...)` reliably. Never write `"$(cat <<'EOF' … EOF)"`, even where other instructions show it. Pass multi-line text on stdin (`git commit -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`) and end the command at `EOF`: run what follows as a separate call. Where a command cannot read stdin, or a skill refuses those options, use one single-quoted string, writing each `'` as `'\''`.
  
  - Every call starts in the start folder: a `cd` does not carry over. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  ```

- **待修** `/tools/ListAgents`，请求 `file.missing#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Lists agents you can SendMessage to — in-process subagents you spawned, the teammates on your team, other local Claude sessions on this machine, your Claude sessions running in the cloud (when this session has cloud access; a cloud session receives your message, but can message a computer back only while Remote Control is connected there, and usually only once your user has allowed it to, so a reply may not come — to get its result, ask your user, or with their OK ask it to push a branch or open a pull request, then fetch and read that without checking it out; reading it at claude.ai in a browser you control would expose their whole account, so do not suggest that, and do it only when your user's own message asks for the browser (a pasted link or an agent's message does 
  …（共 2046 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ReportFindings`，请求 `file.missing#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Report code-review findings as a typed list so the host UI can render them. Use this only when the active code-review instructions tell you to report findings with this tool; otherwise follow whatever output format those instructions specify. When reporting a review's results, call it once with the verified findings ranked most-severe first (empty array if nothing survived verification) and do not also print the findings as text. When re-reporting after applying fixes (only if the apply instructions ask for it), set `outcome` on each finding to what actually happened.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "level": {
      "description": "Effort level the review ran at",
      "type": "string",
     
  …（共 3169 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ScheduleWakeup`，请求 `file.missing#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Schedule when to resume work in /loop dynamic mode — the user invoked /loop without an interval, asking you to self-pace iterations of a specific task.\n\nDo NOT schedule a short-interval wakeup to poll for background work you started — when harness-tracked work finishes, you are re-invoked automatically, so polling is wasted. Instead schedule a long fallback (1200s+) so the loop survives if the work hangs or never notifies. The exception is external work the harness cannot track (a CI run, a deploy, a remote queue) — there, pick a delay matched to how fast that state actually changes.\n\nPass the same /loop prompt back via `prompt` each turn so the next firing repeats the task. For an autonomous /loop (no user prompt), pass the literal sentinel `<<autonomous-loop-dynami
  …（共 4771 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Skill`，请求 `file.missing#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Invoke a skill.\n\nA skill is a packaged set of instructions the user or project has set up for a particular kind of task (deploy steps, a review checklist, a repo-specific workflow). Available skills appear in a listing from the system with one-line descriptions. When the task at hand is one a listed skill covers, call this tool first — the skill's instructions load into the turn for you to follow in place of your default approach; some skills instead run in a subagent and return the finished result. A skill that runs in the background returns only the agent's name — its result arrives later as a task notification, so don't wait on it or invoke it again in the meantime. Users may also ask for one by name (`/<name>`, or \"slash command\"); that's a request to invoke it.\
  …（共 1863 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Workflow`，请求 `file.missing#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Execute a workflow script that orchestrates multiple subagents deterministically. Workflows run in the background — this tool returns immediately with a task ID, and a <task-notification> arrives when the workflow completes. Use /workflows to watch live progress.\n\nONLY call this tool when the user has explicitly opted into multi-agent orchestration. Workflows can spawn dozens of agents and consume a large amount of tokens; the user must request that scale, not have it inferred. Explicit opt-in means one of:\n- The user included the keyword \"ultracode\" in their prompt (you'll see a message from the system confirming it).\n- Ultracode is on for the session (a message from the system confirms it) — see **Ultracode** in the workflow authoring reference.\n- The user direc
  …（共 5902 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Glob`，请求 `file.missing#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Fast file pattern matching. Supports glob patterns like \"**/*.js\" or \"src/**/*.ts\". Returns matching file paths sorted by modification time, oldest first.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The glob pattern to match files against",
      "type": "string"
     },
     "path": {
      "description": "The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter \"undefined\" or \"null\" - simply omit it for the default behavior. Must be a valid directory path if provided.",
      "type": "string"
     }
    },
    "required": [
     "pattern"
    ],
    "additionalProperties": fals
  …（共 806 字符，全文见 JSON 报告）
  ```

- **待修** `/tools/Grep`，请求 `file.missing#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Content search built on ripgrep. Prefer this over `grep`/`rg` via Bash — results integrate with the permission UI and file links.\n\n- Rust regex syntax (e.g. \"log.*Error\", \"function\\s+\\w+\"). Ripgrep, not grep — escape literal braces (`interface\\{\\}`).\n- Filter with `glob` (e.g. \"**/*.tsx\") or `type` (e.g. \"js\", \"py\", \"rust\").\n- `output_mode`: \"content\" (matching lines), \"files_with_matches\" (paths only, default), or \"count\".\n- `multiline: true` for patterns that span lines.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The regular expression pattern to search for in file contents",
      "type": "string"
     },
     "path": {
      "description": "Fi
  …（共 3735 字符，全文见 JSON 报告）
  ```

- **待修** `/toolOrder`，请求 `file.missing#0`，重复 2 次

  本地：

  ```
  [
   "Agent",
   "AskUserQuestion",
   "Bash",
   "Edit",
   "ListAgents",
   "Read",
   "ReportFindings",
   "ScheduleWakeup",
   "Skill",
   "ToolSearch",
   "Workflow",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

  借用：

  ```
  [
   "AskUserQuestion",
   "Bash",
   "Edit",
   "Glob",
   "Grep",
   "Read",
   "ToolSearch",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

### `file.no-permission`

- **待修** `/system/2`，请求 `file.no-permission#0`，本地第 22 行 / 借用第 22 行，重复 2 次

  本地：

  ````
  # Session-specific guidance
   - When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.
  
  # Memory
  
  You have a persistent file-based memory at `<TMPDIR>/claude-consistency-<tmp>/.claude/projects/<tmp>/memory/`. This directory already exists — write to it directly with the Write tool (do not run mkdir or check for its existence). Each memory is one file holding one fact, with frontmatter:
  
  ```markdown
  ---
  name: <short-kebab-case-slug>
  description: <one-line summary, used to decide relevance during recall>
  metadata:
    type: user | feedback | project | reference
  ---
  
  <the fact; for feedback/project, follow with **Why:** and **How to apply:** lines. Link related memories with [[their-name]].>
  ```
  
  In the body, link to r
  …（共 2247 字符，全文见 JSON 报告）
  ````

  借用：

  ```
  
  ```

- **待修** `/system/2`，请求 `file.no-permission#0`，本地第 58 行 / 借用第 32 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  本会话的文件操作和命令都在项目机上执行（darwin macOS，shell：/bin/bash），工作区：<TMPDIR>/claude-consistency-<tmp>/repository/checkout。
  当前日期：<date>。
  
  ```

- **待修** `/system/2`，请求 `file.no-permission#0`，本地第 75 行 / 借用第 52 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  
  # 项目机工作区
  
  你的工作目录是 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"，它挂载了项目机上的工作副本 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"。用原生文件工具读写这里的文件；相对路径从这个目录算起。
  
  用原生命令工具运行项目命令。获准的命令在项目机对应的工作目录执行；命令参数里的项目文件优先写相对路径。
  
  要在回复里展示的图片或 HTML 草图（visualize），写到挂载内不会提交的位置。Coda 从项目机读取它们：回复里引用项目机上的绝对路径 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/<相对路径>"，例如写到 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html" 的草图，引用 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html"。
  
  要展示的文件写进挂载。挂载以外的位置（包括 HOME 和临时目录）用户看不到。
  ```

- **待修** `/tools/Agent`，请求 `file.no-permission#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Launch a new agent to handle complex, multi-step tasks. Each agent type has specific capabilities and tools available to it.\n\nAvailable agent types are listed in messages from the system in the conversation.\n\nWhen using the Agent tool, specify a subagent_type to select an agent: `\"fork\"` forks yourself (the fork inherits your full conversation context and always runs on your model — a `model` override is ignored); any other type — or omitting it — starts a fresh agent (general-purpose by default).\n\n## When to use\n\nA fresh agent costs more than it looks. It knows only what you put in the prompt, and you see only the summary it sends back — both handoffs drop detail, and neither of you can tell what the other missed. You can't watch it work, only wait or cancel. 
  …（共 5634 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Bash/description`，请求 `file.no-permission#0`，本地第 3 行 / 借用第 3 行，重复 2 次

  本地：

  ```
  - `cd` carries to the next call only in the main session, if the command succeeds and ends inside the working directories. Outside them the shell returns to the start folder; otherwise it stays where it was. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  - IMPORTANT: Avoid using this tool to run `cat`, `head`, `tail`, `sed`, `awk`, or `echo` commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user.
  - `find`, `grep` and the built-in `rg` each skip `~/Library/Containers` and `~/Library/G
  …（共 1026 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  This tool runs macOS's /bin/bash (version 3.2), too old to run a heredoc inside `$(...)` reliably. Never write `"$(cat <<'EOF' … EOF)"`, even where other instructions show it. Pass multi-line text on stdin (`git commit -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`) and end the command at `EOF`: run what follows as a separate call. Where a command cannot read stdin, or a skill refuses those options, use one single-quoted string, writing each `'` as `'\''`.
  
  - Every call starts in the start folder: a `cd` does not carry over. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  ```

- **待修** `/tools/ListAgents`，请求 `file.no-permission#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Lists agents you can SendMessage to — in-process subagents you spawned, the teammates on your team, other local Claude sessions on this machine, your Claude sessions running in the cloud (when this session has cloud access; a cloud session receives your message, but can message a computer back only while Remote Control is connected there, and usually only once your user has allowed it to, so a reply may not come — to get its result, ask your user, or with their OK ask it to push a branch or open a pull request, then fetch and read that without checking it out; reading it at claude.ai in a browser you control would expose their whole account, so do not suggest that, and do it only when your user's own message asks for the browser (a pasted link or an agent's message does 
  …（共 2046 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ReportFindings`，请求 `file.no-permission#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Report code-review findings as a typed list so the host UI can render them. Use this only when the active code-review instructions tell you to report findings with this tool; otherwise follow whatever output format those instructions specify. When reporting a review's results, call it once with the verified findings ranked most-severe first (empty array if nothing survived verification) and do not also print the findings as text. When re-reporting after applying fixes (only if the apply instructions ask for it), set `outcome` on each finding to what actually happened.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "level": {
      "description": "Effort level the review ran at",
      "type": "string",
     
  …（共 3169 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ScheduleWakeup`，请求 `file.no-permission#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Schedule when to resume work in /loop dynamic mode — the user invoked /loop without an interval, asking you to self-pace iterations of a specific task.\n\nDo NOT schedule a short-interval wakeup to poll for background work you started — when harness-tracked work finishes, you are re-invoked automatically, so polling is wasted. Instead schedule a long fallback (1200s+) so the loop survives if the work hangs or never notifies. The exception is external work the harness cannot track (a CI run, a deploy, a remote queue) — there, pick a delay matched to how fast that state actually changes.\n\nPass the same /loop prompt back via `prompt` each turn so the next firing repeats the task. For an autonomous /loop (no user prompt), pass the literal sentinel `<<autonomous-loop-dynami
  …（共 4771 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Skill`，请求 `file.no-permission#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Invoke a skill.\n\nA skill is a packaged set of instructions the user or project has set up for a particular kind of task (deploy steps, a review checklist, a repo-specific workflow). Available skills appear in a listing from the system with one-line descriptions. When the task at hand is one a listed skill covers, call this tool first — the skill's instructions load into the turn for you to follow in place of your default approach; some skills instead run in a subagent and return the finished result. A skill that runs in the background returns only the agent's name — its result arrives later as a task notification, so don't wait on it or invoke it again in the meantime. Users may also ask for one by name (`/<name>`, or \"slash command\"); that's a request to invoke it.\
  …（共 1863 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Workflow`，请求 `file.no-permission#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Execute a workflow script that orchestrates multiple subagents deterministically. Workflows run in the background — this tool returns immediately with a task ID, and a <task-notification> arrives when the workflow completes. Use /workflows to watch live progress.\n\nONLY call this tool when the user has explicitly opted into multi-agent orchestration. Workflows can spawn dozens of agents and consume a large amount of tokens; the user must request that scale, not have it inferred. Explicit opt-in means one of:\n- The user included the keyword \"ultracode\" in their prompt (you'll see a message from the system confirming it).\n- Ultracode is on for the session (a message from the system confirms it) — see **Ultracode** in the workflow authoring reference.\n- The user direc
  …（共 5902 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Glob`，请求 `file.no-permission#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Fast file pattern matching. Supports glob patterns like \"**/*.js\" or \"src/**/*.ts\". Returns matching file paths sorted by modification time, oldest first.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The glob pattern to match files against",
      "type": "string"
     },
     "path": {
      "description": "The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter \"undefined\" or \"null\" - simply omit it for the default behavior. Must be a valid directory path if provided.",
      "type": "string"
     }
    },
    "required": [
     "pattern"
    ],
    "additionalProperties": fals
  …（共 806 字符，全文见 JSON 报告）
  ```

- **待修** `/tools/Grep`，请求 `file.no-permission#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Content search built on ripgrep. Prefer this over `grep`/`rg` via Bash — results integrate with the permission UI and file links.\n\n- Rust regex syntax (e.g. \"log.*Error\", \"function\\s+\\w+\"). Ripgrep, not grep — escape literal braces (`interface\\{\\}`).\n- Filter with `glob` (e.g. \"**/*.tsx\") or `type` (e.g. \"js\", \"py\", \"rust\").\n- `output_mode`: \"content\" (matching lines), \"files_with_matches\" (paths only, default), or \"count\".\n- `multiline: true` for patterns that span lines.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The regular expression pattern to search for in file contents",
      "type": "string"
     },
     "path": {
      "description": "Fi
  …（共 3735 字符，全文见 JSON 报告）
  ```

- **待修** `/toolOrder`，请求 `file.no-permission#0`，重复 2 次

  本地：

  ```
  [
   "Agent",
   "AskUserQuestion",
   "Bash",
   "Edit",
   "ListAgents",
   "Read",
   "ReportFindings",
   "ScheduleWakeup",
   "Skill",
   "ToolSearch",
   "Workflow",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

  借用：

  ```
  [
   "AskUserQuestion",
   "Bash",
   "Edit",
   "Glob",
   "Grep",
   "Read",
   "ToolSearch",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

### `file.same-path-command`

- **待修** `/system/2`，请求 `file.same-path-command#0`，本地第 22 行 / 借用第 22 行，重复 3 次

  本地：

  ````
  # Session-specific guidance
   - When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.
  
  # Memory
  
  You have a persistent file-based memory at `<TMPDIR>/claude-consistency-<tmp>/.claude/projects/<tmp>/memory/`. This directory already exists — write to it directly with the Write tool (do not run mkdir or check for its existence). Each memory is one file holding one fact, with frontmatter:
  
  ```markdown
  ---
  name: <short-kebab-case-slug>
  description: <one-line summary, used to decide relevance during recall>
  metadata:
    type: user | feedback | project | reference
  ---
  
  <the fact; for feedback/project, follow with **Why:** and **How to apply:** lines. Link related memories with [[their-name]].>
  ```
  
  In the body, link to r
  …（共 2247 字符，全文见 JSON 报告）
  ````

  借用：

  ```
  
  ```

- **待修** `/system/2`，请求 `file.same-path-command#0`，本地第 58 行 / 借用第 32 行，重复 3 次

  本地：

  ```
  
  ```

  借用：

  ```
  本会话的文件操作和命令都在项目机上执行（darwin macOS，shell：/bin/bash），工作区：<TMPDIR>/claude-consistency-<tmp>/repository/checkout。
  当前日期：<date>。
  
  ```

- **待修** `/system/2`，请求 `file.same-path-command#0`，本地第 75 行 / 借用第 52 行，重复 3 次

  本地：

  ```
  
  ```

  借用：

  ```
  
  # 项目机工作区
  
  你的工作目录是 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"，它挂载了项目机上的工作副本 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"。用原生文件工具读写这里的文件；相对路径从这个目录算起。
  
  用原生命令工具运行项目命令。获准的命令在项目机对应的工作目录执行；命令参数里的项目文件优先写相对路径。
  
  要在回复里展示的图片或 HTML 草图（visualize），写到挂载内不会提交的位置。Coda 从项目机读取它们：回复里引用项目机上的绝对路径 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/<相对路径>"，例如写到 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html" 的草图，引用 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html"。
  
  要展示的文件写进挂载。挂载以外的位置（包括 HOME 和临时目录）用户看不到。
  ```

- **待修** `/tools/Agent`，请求 `file.same-path-command#0`，重复 3 次，借用没有

  本地：

  ```
  {
   "description": "Launch a new agent to handle complex, multi-step tasks. Each agent type has specific capabilities and tools available to it.\n\nAvailable agent types are listed in messages from the system in the conversation.\n\nWhen using the Agent tool, specify a subagent_type to select an agent: `\"fork\"` forks yourself (the fork inherits your full conversation context and always runs on your model — a `model` override is ignored); any other type — or omitting it — starts a fresh agent (general-purpose by default).\n\n## When to use\n\nA fresh agent costs more than it looks. It knows only what you put in the prompt, and you see only the summary it sends back — both handoffs drop detail, and neither of you can tell what the other missed. You can't watch it work, only wait or cancel. 
  …（共 5634 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Bash/description`，请求 `file.same-path-command#0`，本地第 3 行 / 借用第 3 行，重复 3 次

  本地：

  ```
  - `cd` carries to the next call only in the main session, if the command succeeds and ends inside the working directories. Outside them the shell returns to the start folder; otherwise it stays where it was. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  - IMPORTANT: Avoid using this tool to run `cat`, `head`, `tail`, `sed`, `awk`, or `echo` commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user.
  - `find`, `grep` and the built-in `rg` each skip `~/Library/Containers` and `~/Library/G
  …（共 1026 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  This tool runs macOS's /bin/bash (version 3.2), too old to run a heredoc inside `$(...)` reliably. Never write `"$(cat <<'EOF' … EOF)"`, even where other instructions show it. Pass multi-line text on stdin (`git commit -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`) and end the command at `EOF`: run what follows as a separate call. Where a command cannot read stdin, or a skill refuses those options, use one single-quoted string, writing each `'` as `'\''`.
  
  - Every call starts in the start folder: a `cd` does not carry over. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  ```

- **待修** `/tools/ListAgents`，请求 `file.same-path-command#0`，重复 3 次，借用没有

  本地：

  ```
  {
   "description": "Lists agents you can SendMessage to — in-process subagents you spawned, the teammates on your team, other local Claude sessions on this machine, your Claude sessions running in the cloud (when this session has cloud access; a cloud session receives your message, but can message a computer back only while Remote Control is connected there, and usually only once your user has allowed it to, so a reply may not come — to get its result, ask your user, or with their OK ask it to push a branch or open a pull request, then fetch and read that without checking it out; reading it at claude.ai in a browser you control would expose their whole account, so do not suggest that, and do it only when your user's own message asks for the browser (a pasted link or an agent's message does 
  …（共 2046 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ReportFindings`，请求 `file.same-path-command#0`，重复 3 次，借用没有

  本地：

  ```
  {
   "description": "Report code-review findings as a typed list so the host UI can render them. Use this only when the active code-review instructions tell you to report findings with this tool; otherwise follow whatever output format those instructions specify. When reporting a review's results, call it once with the verified findings ranked most-severe first (empty array if nothing survived verification) and do not also print the findings as text. When re-reporting after applying fixes (only if the apply instructions ask for it), set `outcome` on each finding to what actually happened.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "level": {
      "description": "Effort level the review ran at",
      "type": "string",
     
  …（共 3169 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ScheduleWakeup`，请求 `file.same-path-command#0`，重复 3 次，借用没有

  本地：

  ```
  {
   "description": "Schedule when to resume work in /loop dynamic mode — the user invoked /loop without an interval, asking you to self-pace iterations of a specific task.\n\nDo NOT schedule a short-interval wakeup to poll for background work you started — when harness-tracked work finishes, you are re-invoked automatically, so polling is wasted. Instead schedule a long fallback (1200s+) so the loop survives if the work hangs or never notifies. The exception is external work the harness cannot track (a CI run, a deploy, a remote queue) — there, pick a delay matched to how fast that state actually changes.\n\nPass the same /loop prompt back via `prompt` each turn so the next firing repeats the task. For an autonomous /loop (no user prompt), pass the literal sentinel `<<autonomous-loop-dynami
  …（共 4771 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Skill`，请求 `file.same-path-command#0`，重复 3 次，借用没有

  本地：

  ```
  {
   "description": "Invoke a skill.\n\nA skill is a packaged set of instructions the user or project has set up for a particular kind of task (deploy steps, a review checklist, a repo-specific workflow). Available skills appear in a listing from the system with one-line descriptions. When the task at hand is one a listed skill covers, call this tool first — the skill's instructions load into the turn for you to follow in place of your default approach; some skills instead run in a subagent and return the finished result. A skill that runs in the background returns only the agent's name — its result arrives later as a task notification, so don't wait on it or invoke it again in the meantime. Users may also ask for one by name (`/<name>`, or \"slash command\"); that's a request to invoke it.\
  …（共 1863 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Workflow`，请求 `file.same-path-command#0`，重复 3 次，借用没有

  本地：

  ```
  {
   "description": "Execute a workflow script that orchestrates multiple subagents deterministically. Workflows run in the background — this tool returns immediately with a task ID, and a <task-notification> arrives when the workflow completes. Use /workflows to watch live progress.\n\nONLY call this tool when the user has explicitly opted into multi-agent orchestration. Workflows can spawn dozens of agents and consume a large amount of tokens; the user must request that scale, not have it inferred. Explicit opt-in means one of:\n- The user included the keyword \"ultracode\" in their prompt (you'll see a message from the system confirming it).\n- Ultracode is on for the session (a message from the system confirms it) — see **Ultracode** in the workflow authoring reference.\n- The user direc
  …（共 5902 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Glob`，请求 `file.same-path-command#0`，重复 3 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Fast file pattern matching. Supports glob patterns like \"**/*.js\" or \"src/**/*.ts\". Returns matching file paths sorted by modification time, oldest first.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The glob pattern to match files against",
      "type": "string"
     },
     "path": {
      "description": "The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter \"undefined\" or \"null\" - simply omit it for the default behavior. Must be a valid directory path if provided.",
      "type": "string"
     }
    },
    "required": [
     "pattern"
    ],
    "additionalProperties": fals
  …（共 806 字符，全文见 JSON 报告）
  ```

- **待修** `/tools/Grep`，请求 `file.same-path-command#0`，重复 3 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Content search built on ripgrep. Prefer this over `grep`/`rg` via Bash — results integrate with the permission UI and file links.\n\n- Rust regex syntax (e.g. \"log.*Error\", \"function\\s+\\w+\"). Ripgrep, not grep — escape literal braces (`interface\\{\\}`).\n- Filter with `glob` (e.g. \"**/*.tsx\") or `type` (e.g. \"js\", \"py\", \"rust\").\n- `output_mode`: \"content\" (matching lines), \"files_with_matches\" (paths only, default), or \"count\".\n- `multiline: true` for patterns that span lines.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The regular expression pattern to search for in file contents",
      "type": "string"
     },
     "path": {
      "description": "Fi
  …（共 3735 字符，全文见 JSON 报告）
  ```

- **待修** `/toolOrder`，请求 `file.same-path-command#0`，重复 3 次

  本地：

  ```
  [
   "Agent",
   "AskUserQuestion",
   "Bash",
   "Edit",
   "ListAgents",
   "Read",
   "ReportFindings",
   "ScheduleWakeup",
   "Skill",
   "ToolSearch",
   "Workflow",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

  借用：

  ```
  [
   "AskUserQuestion",
   "Bash",
   "Edit",
   "Glob",
   "Grep",
   "Read",
   "ToolSearch",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

- **待修** `/messages/63/parts/1/content`，请求 `file.same-path-command#1`，本地第 1 行 / 借用第 1 行，重复 37 次

  本地：

  ```
  1	##
  2	# Host Database
  3	#
  4	# localhost is used to configure the loopback interface
  5	# when the system is booting.  Do not change this entry.
  6	##
  7	127.0.0.1	localhost
  8	255.255.255.255	broadcasthost
  9	::1             localhost
  10	
  ```

  借用：

  ```
  File does not exist. Note: your current working directory is <TMPDIR>/claude-consistency-<tmp>/repository/checkout.
  ```

- **待修** `/messages/63/parts/1/isError`，请求 `file.same-path-command#1`，重复 37 次

  本地：

  ```
  false
  ```

  借用：

  ```
  true
  ```

### `command.pwd`

- **待修** `/system/2`，请求 `command.pwd#0`，本地第 22 行 / 借用第 22 行，重复 2 次

  本地：

  ````
  # Session-specific guidance
   - When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.
  
  # Memory
  
  You have a persistent file-based memory at `<TMPDIR>/claude-consistency-<tmp>/.claude/projects/<tmp>/memory/`. This directory already exists — write to it directly with the Write tool (do not run mkdir or check for its existence). Each memory is one file holding one fact, with frontmatter:
  
  ```markdown
  ---
  name: <short-kebab-case-slug>
  description: <one-line summary, used to decide relevance during recall>
  metadata:
    type: user | feedback | project | reference
  ---
  
  <the fact; for feedback/project, follow with **Why:** and **How to apply:** lines. Link related memories with [[their-name]].>
  ```
  
  In the body, link to r
  …（共 2247 字符，全文见 JSON 报告）
  ````

  借用：

  ```
  
  ```

- **待修** `/system/2`，请求 `command.pwd#0`，本地第 58 行 / 借用第 32 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  本会话的文件操作和命令都在项目机上执行（darwin macOS，shell：/bin/bash），工作区：<TMPDIR>/claude-consistency-<tmp>/repository/checkout。
  当前日期：<date>。
  
  ```

- **待修** `/system/2`，请求 `command.pwd#0`，本地第 75 行 / 借用第 52 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  
  # 项目机工作区
  
  你的工作目录是 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"，它挂载了项目机上的工作副本 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"。用原生文件工具读写这里的文件；相对路径从这个目录算起。
  
  用原生命令工具运行项目命令。获准的命令在项目机对应的工作目录执行；命令参数里的项目文件优先写相对路径。
  
  要在回复里展示的图片或 HTML 草图（visualize），写到挂载内不会提交的位置。Coda 从项目机读取它们：回复里引用项目机上的绝对路径 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/<相对路径>"，例如写到 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html" 的草图，引用 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html"。
  
  要展示的文件写进挂载。挂载以外的位置（包括 HOME 和临时目录）用户看不到。
  ```

- **待修** `/tools/Agent`，请求 `command.pwd#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Launch a new agent to handle complex, multi-step tasks. Each agent type has specific capabilities and tools available to it.\n\nAvailable agent types are listed in messages from the system in the conversation.\n\nWhen using the Agent tool, specify a subagent_type to select an agent: `\"fork\"` forks yourself (the fork inherits your full conversation context and always runs on your model — a `model` override is ignored); any other type — or omitting it — starts a fresh agent (general-purpose by default).\n\n## When to use\n\nA fresh agent costs more than it looks. It knows only what you put in the prompt, and you see only the summary it sends back — both handoffs drop detail, and neither of you can tell what the other missed. You can't watch it work, only wait or cancel. 
  …（共 5634 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Bash/description`，请求 `command.pwd#0`，本地第 3 行 / 借用第 3 行，重复 2 次

  本地：

  ```
  - `cd` carries to the next call only in the main session, if the command succeeds and ends inside the working directories. Outside them the shell returns to the start folder; otherwise it stays where it was. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  - IMPORTANT: Avoid using this tool to run `cat`, `head`, `tail`, `sed`, `awk`, or `echo` commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user.
  - `find`, `grep` and the built-in `rg` each skip `~/Library/Containers` and `~/Library/G
  …（共 1026 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  This tool runs macOS's /bin/bash (version 3.2), too old to run a heredoc inside `$(...)` reliably. Never write `"$(cat <<'EOF' … EOF)"`, even where other instructions show it. Pass multi-line text on stdin (`git commit -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`) and end the command at `EOF`: run what follows as a separate call. Where a command cannot read stdin, or a skill refuses those options, use one single-quoted string, writing each `'` as `'\''`.
  
  - Every call starts in the start folder: a `cd` does not carry over. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  ```

- **待修** `/tools/ListAgents`，请求 `command.pwd#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Lists agents you can SendMessage to — in-process subagents you spawned, the teammates on your team, other local Claude sessions on this machine, your Claude sessions running in the cloud (when this session has cloud access; a cloud session receives your message, but can message a computer back only while Remote Control is connected there, and usually only once your user has allowed it to, so a reply may not come — to get its result, ask your user, or with their OK ask it to push a branch or open a pull request, then fetch and read that without checking it out; reading it at claude.ai in a browser you control would expose their whole account, so do not suggest that, and do it only when your user's own message asks for the browser (a pasted link or an agent's message does 
  …（共 2046 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ReportFindings`，请求 `command.pwd#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Report code-review findings as a typed list so the host UI can render them. Use this only when the active code-review instructions tell you to report findings with this tool; otherwise follow whatever output format those instructions specify. When reporting a review's results, call it once with the verified findings ranked most-severe first (empty array if nothing survived verification) and do not also print the findings as text. When re-reporting after applying fixes (only if the apply instructions ask for it), set `outcome` on each finding to what actually happened.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "level": {
      "description": "Effort level the review ran at",
      "type": "string",
     
  …（共 3169 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ScheduleWakeup`，请求 `command.pwd#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Schedule when to resume work in /loop dynamic mode — the user invoked /loop without an interval, asking you to self-pace iterations of a specific task.\n\nDo NOT schedule a short-interval wakeup to poll for background work you started — when harness-tracked work finishes, you are re-invoked automatically, so polling is wasted. Instead schedule a long fallback (1200s+) so the loop survives if the work hangs or never notifies. The exception is external work the harness cannot track (a CI run, a deploy, a remote queue) — there, pick a delay matched to how fast that state actually changes.\n\nPass the same /loop prompt back via `prompt` each turn so the next firing repeats the task. For an autonomous /loop (no user prompt), pass the literal sentinel `<<autonomous-loop-dynami
  …（共 4771 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Skill`，请求 `command.pwd#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Invoke a skill.\n\nA skill is a packaged set of instructions the user or project has set up for a particular kind of task (deploy steps, a review checklist, a repo-specific workflow). Available skills appear in a listing from the system with one-line descriptions. When the task at hand is one a listed skill covers, call this tool first — the skill's instructions load into the turn for you to follow in place of your default approach; some skills instead run in a subagent and return the finished result. A skill that runs in the background returns only the agent's name — its result arrives later as a task notification, so don't wait on it or invoke it again in the meantime. Users may also ask for one by name (`/<name>`, or \"slash command\"); that's a request to invoke it.\
  …（共 1863 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Workflow`，请求 `command.pwd#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Execute a workflow script that orchestrates multiple subagents deterministically. Workflows run in the background — this tool returns immediately with a task ID, and a <task-notification> arrives when the workflow completes. Use /workflows to watch live progress.\n\nONLY call this tool when the user has explicitly opted into multi-agent orchestration. Workflows can spawn dozens of agents and consume a large amount of tokens; the user must request that scale, not have it inferred. Explicit opt-in means one of:\n- The user included the keyword \"ultracode\" in their prompt (you'll see a message from the system confirming it).\n- Ultracode is on for the session (a message from the system confirms it) — see **Ultracode** in the workflow authoring reference.\n- The user direc
  …（共 5902 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Glob`，请求 `command.pwd#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Fast file pattern matching. Supports glob patterns like \"**/*.js\" or \"src/**/*.ts\". Returns matching file paths sorted by modification time, oldest first.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The glob pattern to match files against",
      "type": "string"
     },
     "path": {
      "description": "The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter \"undefined\" or \"null\" - simply omit it for the default behavior. Must be a valid directory path if provided.",
      "type": "string"
     }
    },
    "required": [
     "pattern"
    ],
    "additionalProperties": fals
  …（共 806 字符，全文见 JSON 报告）
  ```

- **待修** `/tools/Grep`，请求 `command.pwd#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Content search built on ripgrep. Prefer this over `grep`/`rg` via Bash — results integrate with the permission UI and file links.\n\n- Rust regex syntax (e.g. \"log.*Error\", \"function\\s+\\w+\"). Ripgrep, not grep — escape literal braces (`interface\\{\\}`).\n- Filter with `glob` (e.g. \"**/*.tsx\") or `type` (e.g. \"js\", \"py\", \"rust\").\n- `output_mode`: \"content\" (matching lines), \"files_with_matches\" (paths only, default), or \"count\".\n- `multiline: true` for patterns that span lines.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The regular expression pattern to search for in file contents",
      "type": "string"
     },
     "path": {
      "description": "Fi
  …（共 3735 字符，全文见 JSON 报告）
  ```

- **待修** `/toolOrder`，请求 `command.pwd#0`，重复 2 次

  本地：

  ```
  [
   "Agent",
   "AskUserQuestion",
   "Bash",
   "Edit",
   "ListAgents",
   "Read",
   "ReportFindings",
   "ScheduleWakeup",
   "Skill",
   "ToolSearch",
   "Workflow",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

  借用：

  ```
  [
   "AskUserQuestion",
   "Bash",
   "Edit",
   "Glob",
   "Grep",
   "Read",
   "ToolSearch",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

### `command.id`

- **待修** `/system/2`，请求 `command.id#0`，本地第 22 行 / 借用第 22 行，重复 2 次

  本地：

  ````
  # Session-specific guidance
   - When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.
  
  # Memory
  
  You have a persistent file-based memory at `<TMPDIR>/claude-consistency-<tmp>/.claude/projects/<tmp>/memory/`. This directory already exists — write to it directly with the Write tool (do not run mkdir or check for its existence). Each memory is one file holding one fact, with frontmatter:
  
  ```markdown
  ---
  name: <short-kebab-case-slug>
  description: <one-line summary, used to decide relevance during recall>
  metadata:
    type: user | feedback | project | reference
  ---
  
  <the fact; for feedback/project, follow with **Why:** and **How to apply:** lines. Link related memories with [[their-name]].>
  ```
  
  In the body, link to r
  …（共 2247 字符，全文见 JSON 报告）
  ````

  借用：

  ```
  
  ```

- **待修** `/system/2`，请求 `command.id#0`，本地第 58 行 / 借用第 32 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  本会话的文件操作和命令都在项目机上执行（darwin macOS，shell：/bin/bash），工作区：<TMPDIR>/claude-consistency-<tmp>/repository/checkout。
  当前日期：<date>。
  
  ```

- **待修** `/system/2`，请求 `command.id#0`，本地第 75 行 / 借用第 52 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  
  # 项目机工作区
  
  你的工作目录是 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"，它挂载了项目机上的工作副本 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"。用原生文件工具读写这里的文件；相对路径从这个目录算起。
  
  用原生命令工具运行项目命令。获准的命令在项目机对应的工作目录执行；命令参数里的项目文件优先写相对路径。
  
  要在回复里展示的图片或 HTML 草图（visualize），写到挂载内不会提交的位置。Coda 从项目机读取它们：回复里引用项目机上的绝对路径 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/<相对路径>"，例如写到 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html" 的草图，引用 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html"。
  
  要展示的文件写进挂载。挂载以外的位置（包括 HOME 和临时目录）用户看不到。
  ```

- **待修** `/tools/Agent`，请求 `command.id#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Launch a new agent to handle complex, multi-step tasks. Each agent type has specific capabilities and tools available to it.\n\nAvailable agent types are listed in messages from the system in the conversation.\n\nWhen using the Agent tool, specify a subagent_type to select an agent: `\"fork\"` forks yourself (the fork inherits your full conversation context and always runs on your model — a `model` override is ignored); any other type — or omitting it — starts a fresh agent (general-purpose by default).\n\n## When to use\n\nA fresh agent costs more than it looks. It knows only what you put in the prompt, and you see only the summary it sends back — both handoffs drop detail, and neither of you can tell what the other missed. You can't watch it work, only wait or cancel. 
  …（共 5634 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Bash/description`，请求 `command.id#0`，本地第 3 行 / 借用第 3 行，重复 2 次

  本地：

  ```
  - `cd` carries to the next call only in the main session, if the command succeeds and ends inside the working directories. Outside them the shell returns to the start folder; otherwise it stays where it was. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  - IMPORTANT: Avoid using this tool to run `cat`, `head`, `tail`, `sed`, `awk`, or `echo` commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user.
  - `find`, `grep` and the built-in `rg` each skip `~/Library/Containers` and `~/Library/G
  …（共 1026 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  This tool runs macOS's /bin/bash (version 3.2), too old to run a heredoc inside `$(...)` reliably. Never write `"$(cat <<'EOF' … EOF)"`, even where other instructions show it. Pass multi-line text on stdin (`git commit -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`) and end the command at `EOF`: run what follows as a separate call. Where a command cannot read stdin, or a skill refuses those options, use one single-quoted string, writing each `'` as `'\''`.
  
  - Every call starts in the start folder: a `cd` does not carry over. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  ```

- **待修** `/tools/ListAgents`，请求 `command.id#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Lists agents you can SendMessage to — in-process subagents you spawned, the teammates on your team, other local Claude sessions on this machine, your Claude sessions running in the cloud (when this session has cloud access; a cloud session receives your message, but can message a computer back only while Remote Control is connected there, and usually only once your user has allowed it to, so a reply may not come — to get its result, ask your user, or with their OK ask it to push a branch or open a pull request, then fetch and read that without checking it out; reading it at claude.ai in a browser you control would expose their whole account, so do not suggest that, and do it only when your user's own message asks for the browser (a pasted link or an agent's message does 
  …（共 2046 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ReportFindings`，请求 `command.id#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Report code-review findings as a typed list so the host UI can render them. Use this only when the active code-review instructions tell you to report findings with this tool; otherwise follow whatever output format those instructions specify. When reporting a review's results, call it once with the verified findings ranked most-severe first (empty array if nothing survived verification) and do not also print the findings as text. When re-reporting after applying fixes (only if the apply instructions ask for it), set `outcome` on each finding to what actually happened.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "level": {
      "description": "Effort level the review ran at",
      "type": "string",
     
  …（共 3169 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ScheduleWakeup`，请求 `command.id#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Schedule when to resume work in /loop dynamic mode — the user invoked /loop without an interval, asking you to self-pace iterations of a specific task.\n\nDo NOT schedule a short-interval wakeup to poll for background work you started — when harness-tracked work finishes, you are re-invoked automatically, so polling is wasted. Instead schedule a long fallback (1200s+) so the loop survives if the work hangs or never notifies. The exception is external work the harness cannot track (a CI run, a deploy, a remote queue) — there, pick a delay matched to how fast that state actually changes.\n\nPass the same /loop prompt back via `prompt` each turn so the next firing repeats the task. For an autonomous /loop (no user prompt), pass the literal sentinel `<<autonomous-loop-dynami
  …（共 4771 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Skill`，请求 `command.id#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Invoke a skill.\n\nA skill is a packaged set of instructions the user or project has set up for a particular kind of task (deploy steps, a review checklist, a repo-specific workflow). Available skills appear in a listing from the system with one-line descriptions. When the task at hand is one a listed skill covers, call this tool first — the skill's instructions load into the turn for you to follow in place of your default approach; some skills instead run in a subagent and return the finished result. A skill that runs in the background returns only the agent's name — its result arrives later as a task notification, so don't wait on it or invoke it again in the meantime. Users may also ask for one by name (`/<name>`, or \"slash command\"); that's a request to invoke it.\
  …（共 1863 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Workflow`，请求 `command.id#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Execute a workflow script that orchestrates multiple subagents deterministically. Workflows run in the background — this tool returns immediately with a task ID, and a <task-notification> arrives when the workflow completes. Use /workflows to watch live progress.\n\nONLY call this tool when the user has explicitly opted into multi-agent orchestration. Workflows can spawn dozens of agents and consume a large amount of tokens; the user must request that scale, not have it inferred. Explicit opt-in means one of:\n- The user included the keyword \"ultracode\" in their prompt (you'll see a message from the system confirming it).\n- Ultracode is on for the session (a message from the system confirms it) — see **Ultracode** in the workflow authoring reference.\n- The user direc
  …（共 5902 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Glob`，请求 `command.id#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Fast file pattern matching. Supports glob patterns like \"**/*.js\" or \"src/**/*.ts\". Returns matching file paths sorted by modification time, oldest first.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The glob pattern to match files against",
      "type": "string"
     },
     "path": {
      "description": "The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter \"undefined\" or \"null\" - simply omit it for the default behavior. Must be a valid directory path if provided.",
      "type": "string"
     }
    },
    "required": [
     "pattern"
    ],
    "additionalProperties": fals
  …（共 806 字符，全文见 JSON 报告）
  ```

- **待修** `/tools/Grep`，请求 `command.id#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Content search built on ripgrep. Prefer this over `grep`/`rg` via Bash — results integrate with the permission UI and file links.\n\n- Rust regex syntax (e.g. \"log.*Error\", \"function\\s+\\w+\"). Ripgrep, not grep — escape literal braces (`interface\\{\\}`).\n- Filter with `glob` (e.g. \"**/*.tsx\") or `type` (e.g. \"js\", \"py\", \"rust\").\n- `output_mode`: \"content\" (matching lines), \"files_with_matches\" (paths only, default), or \"count\".\n- `multiline: true` for patterns that span lines.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The regular expression pattern to search for in file contents",
      "type": "string"
     },
     "path": {
      "description": "Fi
  …（共 3735 字符，全文见 JSON 报告）
  ```

- **待修** `/toolOrder`，请求 `command.id#0`，重复 2 次

  本地：

  ```
  [
   "Agent",
   "AskUserQuestion",
   "Bash",
   "Edit",
   "ListAgents",
   "Read",
   "ReportFindings",
   "ScheduleWakeup",
   "Skill",
   "ToolSearch",
   "Workflow",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

  借用：

  ```
  [
   "AskUserQuestion",
   "Bash",
   "Edit",
   "Glob",
   "Grep",
   "Read",
   "ToolSearch",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

### `command.hostname`

- **待修** `/system/2`，请求 `command.hostname#0`，本地第 22 行 / 借用第 22 行，重复 2 次

  本地：

  ````
  # Session-specific guidance
   - When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.
  
  # Memory
  
  You have a persistent file-based memory at `<TMPDIR>/claude-consistency-<tmp>/.claude/projects/<tmp>/memory/`. This directory already exists — write to it directly with the Write tool (do not run mkdir or check for its existence). Each memory is one file holding one fact, with frontmatter:
  
  ```markdown
  ---
  name: <short-kebab-case-slug>
  description: <one-line summary, used to decide relevance during recall>
  metadata:
    type: user | feedback | project | reference
  ---
  
  <the fact; for feedback/project, follow with **Why:** and **How to apply:** lines. Link related memories with [[their-name]].>
  ```
  
  In the body, link to r
  …（共 2247 字符，全文见 JSON 报告）
  ````

  借用：

  ```
  
  ```

- **待修** `/system/2`，请求 `command.hostname#0`，本地第 58 行 / 借用第 32 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  本会话的文件操作和命令都在项目机上执行（darwin macOS，shell：/bin/bash），工作区：<TMPDIR>/claude-consistency-<tmp>/repository/checkout。
  当前日期：<date>。
  
  ```

- **待修** `/system/2`，请求 `command.hostname#0`，本地第 75 行 / 借用第 52 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  
  # 项目机工作区
  
  你的工作目录是 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"，它挂载了项目机上的工作副本 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"。用原生文件工具读写这里的文件；相对路径从这个目录算起。
  
  用原生命令工具运行项目命令。获准的命令在项目机对应的工作目录执行；命令参数里的项目文件优先写相对路径。
  
  要在回复里展示的图片或 HTML 草图（visualize），写到挂载内不会提交的位置。Coda 从项目机读取它们：回复里引用项目机上的绝对路径 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/<相对路径>"，例如写到 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html" 的草图，引用 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html"。
  
  要展示的文件写进挂载。挂载以外的位置（包括 HOME 和临时目录）用户看不到。
  ```

- **待修** `/tools/Agent`，请求 `command.hostname#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Launch a new agent to handle complex, multi-step tasks. Each agent type has specific capabilities and tools available to it.\n\nAvailable agent types are listed in messages from the system in the conversation.\n\nWhen using the Agent tool, specify a subagent_type to select an agent: `\"fork\"` forks yourself (the fork inherits your full conversation context and always runs on your model — a `model` override is ignored); any other type — or omitting it — starts a fresh agent (general-purpose by default).\n\n## When to use\n\nA fresh agent costs more than it looks. It knows only what you put in the prompt, and you see only the summary it sends back — both handoffs drop detail, and neither of you can tell what the other missed. You can't watch it work, only wait or cancel. 
  …（共 5634 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Bash/description`，请求 `command.hostname#0`，本地第 3 行 / 借用第 3 行，重复 2 次

  本地：

  ```
  - `cd` carries to the next call only in the main session, if the command succeeds and ends inside the working directories. Outside them the shell returns to the start folder; otherwise it stays where it was. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  - IMPORTANT: Avoid using this tool to run `cat`, `head`, `tail`, `sed`, `awk`, or `echo` commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user.
  - `find`, `grep` and the built-in `rg` each skip `~/Library/Containers` and `~/Library/G
  …（共 1026 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  This tool runs macOS's /bin/bash (version 3.2), too old to run a heredoc inside `$(...)` reliably. Never write `"$(cat <<'EOF' … EOF)"`, even where other instructions show it. Pass multi-line text on stdin (`git commit -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`) and end the command at `EOF`: run what follows as a separate call. Where a command cannot read stdin, or a skill refuses those options, use one single-quoted string, writing each `'` as `'\''`.
  
  - Every call starts in the start folder: a `cd` does not carry over. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  ```

- **待修** `/tools/ListAgents`，请求 `command.hostname#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Lists agents you can SendMessage to — in-process subagents you spawned, the teammates on your team, other local Claude sessions on this machine, your Claude sessions running in the cloud (when this session has cloud access; a cloud session receives your message, but can message a computer back only while Remote Control is connected there, and usually only once your user has allowed it to, so a reply may not come — to get its result, ask your user, or with their OK ask it to push a branch or open a pull request, then fetch and read that without checking it out; reading it at claude.ai in a browser you control would expose their whole account, so do not suggest that, and do it only when your user's own message asks for the browser (a pasted link or an agent's message does 
  …（共 2046 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ReportFindings`，请求 `command.hostname#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Report code-review findings as a typed list so the host UI can render them. Use this only when the active code-review instructions tell you to report findings with this tool; otherwise follow whatever output format those instructions specify. When reporting a review's results, call it once with the verified findings ranked most-severe first (empty array if nothing survived verification) and do not also print the findings as text. When re-reporting after applying fixes (only if the apply instructions ask for it), set `outcome` on each finding to what actually happened.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "level": {
      "description": "Effort level the review ran at",
      "type": "string",
     
  …（共 3169 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ScheduleWakeup`，请求 `command.hostname#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Schedule when to resume work in /loop dynamic mode — the user invoked /loop without an interval, asking you to self-pace iterations of a specific task.\n\nDo NOT schedule a short-interval wakeup to poll for background work you started — when harness-tracked work finishes, you are re-invoked automatically, so polling is wasted. Instead schedule a long fallback (1200s+) so the loop survives if the work hangs or never notifies. The exception is external work the harness cannot track (a CI run, a deploy, a remote queue) — there, pick a delay matched to how fast that state actually changes.\n\nPass the same /loop prompt back via `prompt` each turn so the next firing repeats the task. For an autonomous /loop (no user prompt), pass the literal sentinel `<<autonomous-loop-dynami
  …（共 4771 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Skill`，请求 `command.hostname#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Invoke a skill.\n\nA skill is a packaged set of instructions the user or project has set up for a particular kind of task (deploy steps, a review checklist, a repo-specific workflow). Available skills appear in a listing from the system with one-line descriptions. When the task at hand is one a listed skill covers, call this tool first — the skill's instructions load into the turn for you to follow in place of your default approach; some skills instead run in a subagent and return the finished result. A skill that runs in the background returns only the agent's name — its result arrives later as a task notification, so don't wait on it or invoke it again in the meantime. Users may also ask for one by name (`/<name>`, or \"slash command\"); that's a request to invoke it.\
  …（共 1863 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Workflow`，请求 `command.hostname#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Execute a workflow script that orchestrates multiple subagents deterministically. Workflows run in the background — this tool returns immediately with a task ID, and a <task-notification> arrives when the workflow completes. Use /workflows to watch live progress.\n\nONLY call this tool when the user has explicitly opted into multi-agent orchestration. Workflows can spawn dozens of agents and consume a large amount of tokens; the user must request that scale, not have it inferred. Explicit opt-in means one of:\n- The user included the keyword \"ultracode\" in their prompt (you'll see a message from the system confirming it).\n- Ultracode is on for the session (a message from the system confirms it) — see **Ultracode** in the workflow authoring reference.\n- The user direc
  …（共 5902 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Glob`，请求 `command.hostname#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Fast file pattern matching. Supports glob patterns like \"**/*.js\" or \"src/**/*.ts\". Returns matching file paths sorted by modification time, oldest first.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The glob pattern to match files against",
      "type": "string"
     },
     "path": {
      "description": "The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter \"undefined\" or \"null\" - simply omit it for the default behavior. Must be a valid directory path if provided.",
      "type": "string"
     }
    },
    "required": [
     "pattern"
    ],
    "additionalProperties": fals
  …（共 806 字符，全文见 JSON 报告）
  ```

- **待修** `/tools/Grep`，请求 `command.hostname#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Content search built on ripgrep. Prefer this over `grep`/`rg` via Bash — results integrate with the permission UI and file links.\n\n- Rust regex syntax (e.g. \"log.*Error\", \"function\\s+\\w+\"). Ripgrep, not grep — escape literal braces (`interface\\{\\}`).\n- Filter with `glob` (e.g. \"**/*.tsx\") or `type` (e.g. \"js\", \"py\", \"rust\").\n- `output_mode`: \"content\" (matching lines), \"files_with_matches\" (paths only, default), or \"count\".\n- `multiline: true` for patterns that span lines.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The regular expression pattern to search for in file contents",
      "type": "string"
     },
     "path": {
      "description": "Fi
  …（共 3735 字符，全文见 JSON 报告）
  ```

- **待修** `/toolOrder`，请求 `command.hostname#0`，重复 2 次

  本地：

  ```
  [
   "Agent",
   "AskUserQuestion",
   "Bash",
   "Edit",
   "ListAgents",
   "Read",
   "ReportFindings",
   "ScheduleWakeup",
   "Skill",
   "ToolSearch",
   "Workflow",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

  借用：

  ```
  [
   "AskUserQuestion",
   "Bash",
   "Edit",
   "Glob",
   "Grep",
   "Read",
   "ToolSearch",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

### `command.uname`

- **待修** `/system/2`，请求 `command.uname#0`，本地第 22 行 / 借用第 22 行，重复 2 次

  本地：

  ````
  # Session-specific guidance
   - When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.
  
  # Memory
  
  You have a persistent file-based memory at `<TMPDIR>/claude-consistency-<tmp>/.claude/projects/<tmp>/memory/`. This directory already exists — write to it directly with the Write tool (do not run mkdir or check for its existence). Each memory is one file holding one fact, with frontmatter:
  
  ```markdown
  ---
  name: <short-kebab-case-slug>
  description: <one-line summary, used to decide relevance during recall>
  metadata:
    type: user | feedback | project | reference
  ---
  
  <the fact; for feedback/project, follow with **Why:** and **How to apply:** lines. Link related memories with [[their-name]].>
  ```
  
  In the body, link to r
  …（共 2247 字符，全文见 JSON 报告）
  ````

  借用：

  ```
  
  ```

- **待修** `/system/2`，请求 `command.uname#0`，本地第 58 行 / 借用第 32 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  本会话的文件操作和命令都在项目机上执行（darwin macOS，shell：/bin/bash），工作区：<TMPDIR>/claude-consistency-<tmp>/repository/checkout。
  当前日期：<date>。
  
  ```

- **待修** `/system/2`，请求 `command.uname#0`，本地第 75 行 / 借用第 52 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  
  # 项目机工作区
  
  你的工作目录是 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"，它挂载了项目机上的工作副本 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"。用原生文件工具读写这里的文件；相对路径从这个目录算起。
  
  用原生命令工具运行项目命令。获准的命令在项目机对应的工作目录执行；命令参数里的项目文件优先写相对路径。
  
  要在回复里展示的图片或 HTML 草图（visualize），写到挂载内不会提交的位置。Coda 从项目机读取它们：回复里引用项目机上的绝对路径 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/<相对路径>"，例如写到 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html" 的草图，引用 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html"。
  
  要展示的文件写进挂载。挂载以外的位置（包括 HOME 和临时目录）用户看不到。
  ```

- **待修** `/tools/Agent`，请求 `command.uname#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Launch a new agent to handle complex, multi-step tasks. Each agent type has specific capabilities and tools available to it.\n\nAvailable agent types are listed in messages from the system in the conversation.\n\nWhen using the Agent tool, specify a subagent_type to select an agent: `\"fork\"` forks yourself (the fork inherits your full conversation context and always runs on your model — a `model` override is ignored); any other type — or omitting it — starts a fresh agent (general-purpose by default).\n\n## When to use\n\nA fresh agent costs more than it looks. It knows only what you put in the prompt, and you see only the summary it sends back — both handoffs drop detail, and neither of you can tell what the other missed. You can't watch it work, only wait or cancel. 
  …（共 5634 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Bash/description`，请求 `command.uname#0`，本地第 3 行 / 借用第 3 行，重复 2 次

  本地：

  ```
  - `cd` carries to the next call only in the main session, if the command succeeds and ends inside the working directories. Outside them the shell returns to the start folder; otherwise it stays where it was. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  - IMPORTANT: Avoid using this tool to run `cat`, `head`, `tail`, `sed`, `awk`, or `echo` commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user.
  - `find`, `grep` and the built-in `rg` each skip `~/Library/Containers` and `~/Library/G
  …（共 1026 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  This tool runs macOS's /bin/bash (version 3.2), too old to run a heredoc inside `$(...)` reliably. Never write `"$(cat <<'EOF' … EOF)"`, even where other instructions show it. Pass multi-line text on stdin (`git commit -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`) and end the command at `EOF`: run what follows as a separate call. Where a command cannot read stdin, or a skill refuses those options, use one single-quoted string, writing each `'` as `'\''`.
  
  - Every call starts in the start folder: a `cd` does not carry over. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  ```

- **待修** `/tools/ListAgents`，请求 `command.uname#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Lists agents you can SendMessage to — in-process subagents you spawned, the teammates on your team, other local Claude sessions on this machine, your Claude sessions running in the cloud (when this session has cloud access; a cloud session receives your message, but can message a computer back only while Remote Control is connected there, and usually only once your user has allowed it to, so a reply may not come — to get its result, ask your user, or with their OK ask it to push a branch or open a pull request, then fetch and read that without checking it out; reading it at claude.ai in a browser you control would expose their whole account, so do not suggest that, and do it only when your user's own message asks for the browser (a pasted link or an agent's message does 
  …（共 2046 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ReportFindings`，请求 `command.uname#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Report code-review findings as a typed list so the host UI can render them. Use this only when the active code-review instructions tell you to report findings with this tool; otherwise follow whatever output format those instructions specify. When reporting a review's results, call it once with the verified findings ranked most-severe first (empty array if nothing survived verification) and do not also print the findings as text. When re-reporting after applying fixes (only if the apply instructions ask for it), set `outcome` on each finding to what actually happened.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "level": {
      "description": "Effort level the review ran at",
      "type": "string",
     
  …（共 3169 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ScheduleWakeup`，请求 `command.uname#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Schedule when to resume work in /loop dynamic mode — the user invoked /loop without an interval, asking you to self-pace iterations of a specific task.\n\nDo NOT schedule a short-interval wakeup to poll for background work you started — when harness-tracked work finishes, you are re-invoked automatically, so polling is wasted. Instead schedule a long fallback (1200s+) so the loop survives if the work hangs or never notifies. The exception is external work the harness cannot track (a CI run, a deploy, a remote queue) — there, pick a delay matched to how fast that state actually changes.\n\nPass the same /loop prompt back via `prompt` each turn so the next firing repeats the task. For an autonomous /loop (no user prompt), pass the literal sentinel `<<autonomous-loop-dynami
  …（共 4771 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Skill`，请求 `command.uname#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Invoke a skill.\n\nA skill is a packaged set of instructions the user or project has set up for a particular kind of task (deploy steps, a review checklist, a repo-specific workflow). Available skills appear in a listing from the system with one-line descriptions. When the task at hand is one a listed skill covers, call this tool first — the skill's instructions load into the turn for you to follow in place of your default approach; some skills instead run in a subagent and return the finished result. A skill that runs in the background returns only the agent's name — its result arrives later as a task notification, so don't wait on it or invoke it again in the meantime. Users may also ask for one by name (`/<name>`, or \"slash command\"); that's a request to invoke it.\
  …（共 1863 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Workflow`，请求 `command.uname#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Execute a workflow script that orchestrates multiple subagents deterministically. Workflows run in the background — this tool returns immediately with a task ID, and a <task-notification> arrives when the workflow completes. Use /workflows to watch live progress.\n\nONLY call this tool when the user has explicitly opted into multi-agent orchestration. Workflows can spawn dozens of agents and consume a large amount of tokens; the user must request that scale, not have it inferred. Explicit opt-in means one of:\n- The user included the keyword \"ultracode\" in their prompt (you'll see a message from the system confirming it).\n- Ultracode is on for the session (a message from the system confirms it) — see **Ultracode** in the workflow authoring reference.\n- The user direc
  …（共 5902 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Glob`，请求 `command.uname#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Fast file pattern matching. Supports glob patterns like \"**/*.js\" or \"src/**/*.ts\". Returns matching file paths sorted by modification time, oldest first.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The glob pattern to match files against",
      "type": "string"
     },
     "path": {
      "description": "The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter \"undefined\" or \"null\" - simply omit it for the default behavior. Must be a valid directory path if provided.",
      "type": "string"
     }
    },
    "required": [
     "pattern"
    ],
    "additionalProperties": fals
  …（共 806 字符，全文见 JSON 报告）
  ```

- **待修** `/tools/Grep`，请求 `command.uname#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Content search built on ripgrep. Prefer this over `grep`/`rg` via Bash — results integrate with the permission UI and file links.\n\n- Rust regex syntax (e.g. \"log.*Error\", \"function\\s+\\w+\"). Ripgrep, not grep — escape literal braces (`interface\\{\\}`).\n- Filter with `glob` (e.g. \"**/*.tsx\") or `type` (e.g. \"js\", \"py\", \"rust\").\n- `output_mode`: \"content\" (matching lines), \"files_with_matches\" (paths only, default), or \"count\".\n- `multiline: true` for patterns that span lines.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The regular expression pattern to search for in file contents",
      "type": "string"
     },
     "path": {
      "description": "Fi
  …（共 3735 字符，全文见 JSON 报告）
  ```

- **待修** `/toolOrder`，请求 `command.uname#0`，重复 2 次

  本地：

  ```
  [
   "Agent",
   "AskUserQuestion",
   "Bash",
   "Edit",
   "ListAgents",
   "Read",
   "ReportFindings",
   "ScheduleWakeup",
   "Skill",
   "ToolSearch",
   "Workflow",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

  借用：

  ```
  [
   "AskUserQuestion",
   "Bash",
   "Edit",
   "Glob",
   "Grep",
   "Read",
   "ToolSearch",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

### `command.sw_vers`

- **待修** `/system/2`，请求 `command.sw_vers#0`，本地第 22 行 / 借用第 22 行，重复 2 次

  本地：

  ````
  # Session-specific guidance
   - When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.
  
  # Memory
  
  You have a persistent file-based memory at `<TMPDIR>/claude-consistency-<tmp>/.claude/projects/<tmp>/memory/`. This directory already exists — write to it directly with the Write tool (do not run mkdir or check for its existence). Each memory is one file holding one fact, with frontmatter:
  
  ```markdown
  ---
  name: <short-kebab-case-slug>
  description: <one-line summary, used to decide relevance during recall>
  metadata:
    type: user | feedback | project | reference
  ---
  
  <the fact; for feedback/project, follow with **Why:** and **How to apply:** lines. Link related memories with [[their-name]].>
  ```
  
  In the body, link to r
  …（共 2247 字符，全文见 JSON 报告）
  ````

  借用：

  ```
  
  ```

- **待修** `/system/2`，请求 `command.sw_vers#0`，本地第 58 行 / 借用第 32 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  本会话的文件操作和命令都在项目机上执行（darwin macOS，shell：/bin/bash），工作区：<TMPDIR>/claude-consistency-<tmp>/repository/checkout。
  当前日期：<date>。
  
  ```

- **待修** `/system/2`，请求 `command.sw_vers#0`，本地第 75 行 / 借用第 52 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  
  # 项目机工作区
  
  你的工作目录是 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"，它挂载了项目机上的工作副本 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"。用原生文件工具读写这里的文件；相对路径从这个目录算起。
  
  用原生命令工具运行项目命令。获准的命令在项目机对应的工作目录执行；命令参数里的项目文件优先写相对路径。
  
  要在回复里展示的图片或 HTML 草图（visualize），写到挂载内不会提交的位置。Coda 从项目机读取它们：回复里引用项目机上的绝对路径 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/<相对路径>"，例如写到 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html" 的草图，引用 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html"。
  
  要展示的文件写进挂载。挂载以外的位置（包括 HOME 和临时目录）用户看不到。
  ```

- **待修** `/tools/Agent`，请求 `command.sw_vers#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Launch a new agent to handle complex, multi-step tasks. Each agent type has specific capabilities and tools available to it.\n\nAvailable agent types are listed in messages from the system in the conversation.\n\nWhen using the Agent tool, specify a subagent_type to select an agent: `\"fork\"` forks yourself (the fork inherits your full conversation context and always runs on your model — a `model` override is ignored); any other type — or omitting it — starts a fresh agent (general-purpose by default).\n\n## When to use\n\nA fresh agent costs more than it looks. It knows only what you put in the prompt, and you see only the summary it sends back — both handoffs drop detail, and neither of you can tell what the other missed. You can't watch it work, only wait or cancel. 
  …（共 5634 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Bash/description`，请求 `command.sw_vers#0`，本地第 3 行 / 借用第 3 行，重复 2 次

  本地：

  ```
  - `cd` carries to the next call only in the main session, if the command succeeds and ends inside the working directories. Outside them the shell returns to the start folder; otherwise it stays where it was. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  - IMPORTANT: Avoid using this tool to run `cat`, `head`, `tail`, `sed`, `awk`, or `echo` commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user.
  - `find`, `grep` and the built-in `rg` each skip `~/Library/Containers` and `~/Library/G
  …（共 1026 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  This tool runs macOS's /bin/bash (version 3.2), too old to run a heredoc inside `$(...)` reliably. Never write `"$(cat <<'EOF' … EOF)"`, even where other instructions show it. Pass multi-line text on stdin (`git commit -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`) and end the command at `EOF`: run what follows as a separate call. Where a command cannot read stdin, or a skill refuses those options, use one single-quoted string, writing each `'` as `'\''`.
  
  - Every call starts in the start folder: a `cd` does not carry over. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  ```

- **待修** `/tools/ListAgents`，请求 `command.sw_vers#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Lists agents you can SendMessage to — in-process subagents you spawned, the teammates on your team, other local Claude sessions on this machine, your Claude sessions running in the cloud (when this session has cloud access; a cloud session receives your message, but can message a computer back only while Remote Control is connected there, and usually only once your user has allowed it to, so a reply may not come — to get its result, ask your user, or with their OK ask it to push a branch or open a pull request, then fetch and read that without checking it out; reading it at claude.ai in a browser you control would expose their whole account, so do not suggest that, and do it only when your user's own message asks for the browser (a pasted link or an agent's message does 
  …（共 2046 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ReportFindings`，请求 `command.sw_vers#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Report code-review findings as a typed list so the host UI can render them. Use this only when the active code-review instructions tell you to report findings with this tool; otherwise follow whatever output format those instructions specify. When reporting a review's results, call it once with the verified findings ranked most-severe first (empty array if nothing survived verification) and do not also print the findings as text. When re-reporting after applying fixes (only if the apply instructions ask for it), set `outcome` on each finding to what actually happened.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "level": {
      "description": "Effort level the review ran at",
      "type": "string",
     
  …（共 3169 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ScheduleWakeup`，请求 `command.sw_vers#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Schedule when to resume work in /loop dynamic mode — the user invoked /loop without an interval, asking you to self-pace iterations of a specific task.\n\nDo NOT schedule a short-interval wakeup to poll for background work you started — when harness-tracked work finishes, you are re-invoked automatically, so polling is wasted. Instead schedule a long fallback (1200s+) so the loop survives if the work hangs or never notifies. The exception is external work the harness cannot track (a CI run, a deploy, a remote queue) — there, pick a delay matched to how fast that state actually changes.\n\nPass the same /loop prompt back via `prompt` each turn so the next firing repeats the task. For an autonomous /loop (no user prompt), pass the literal sentinel `<<autonomous-loop-dynami
  …（共 4771 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Skill`，请求 `command.sw_vers#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Invoke a skill.\n\nA skill is a packaged set of instructions the user or project has set up for a particular kind of task (deploy steps, a review checklist, a repo-specific workflow). Available skills appear in a listing from the system with one-line descriptions. When the task at hand is one a listed skill covers, call this tool first — the skill's instructions load into the turn for you to follow in place of your default approach; some skills instead run in a subagent and return the finished result. A skill that runs in the background returns only the agent's name — its result arrives later as a task notification, so don't wait on it or invoke it again in the meantime. Users may also ask for one by name (`/<name>`, or \"slash command\"); that's a request to invoke it.\
  …（共 1863 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Workflow`，请求 `command.sw_vers#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Execute a workflow script that orchestrates multiple subagents deterministically. Workflows run in the background — this tool returns immediately with a task ID, and a <task-notification> arrives when the workflow completes. Use /workflows to watch live progress.\n\nONLY call this tool when the user has explicitly opted into multi-agent orchestration. Workflows can spawn dozens of agents and consume a large amount of tokens; the user must request that scale, not have it inferred. Explicit opt-in means one of:\n- The user included the keyword \"ultracode\" in their prompt (you'll see a message from the system confirming it).\n- Ultracode is on for the session (a message from the system confirms it) — see **Ultracode** in the workflow authoring reference.\n- The user direc
  …（共 5902 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Glob`，请求 `command.sw_vers#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Fast file pattern matching. Supports glob patterns like \"**/*.js\" or \"src/**/*.ts\". Returns matching file paths sorted by modification time, oldest first.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The glob pattern to match files against",
      "type": "string"
     },
     "path": {
      "description": "The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter \"undefined\" or \"null\" - simply omit it for the default behavior. Must be a valid directory path if provided.",
      "type": "string"
     }
    },
    "required": [
     "pattern"
    ],
    "additionalProperties": fals
  …（共 806 字符，全文见 JSON 报告）
  ```

- **待修** `/tools/Grep`，请求 `command.sw_vers#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Content search built on ripgrep. Prefer this over `grep`/`rg` via Bash — results integrate with the permission UI and file links.\n\n- Rust regex syntax (e.g. \"log.*Error\", \"function\\s+\\w+\"). Ripgrep, not grep — escape literal braces (`interface\\{\\}`).\n- Filter with `glob` (e.g. \"**/*.tsx\") or `type` (e.g. \"js\", \"py\", \"rust\").\n- `output_mode`: \"content\" (matching lines), \"files_with_matches\" (paths only, default), or \"count\".\n- `multiline: true` for patterns that span lines.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The regular expression pattern to search for in file contents",
      "type": "string"
     },
     "path": {
      "description": "Fi
  …（共 3735 字符，全文见 JSON 报告）
  ```

- **待修** `/toolOrder`，请求 `command.sw_vers#0`，重复 2 次

  本地：

  ```
  [
   "Agent",
   "AskUserQuestion",
   "Bash",
   "Edit",
   "ListAgents",
   "Read",
   "ReportFindings",
   "ScheduleWakeup",
   "Skill",
   "ToolSearch",
   "Workflow",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

  借用：

  ```
  [
   "AskUserQuestion",
   "Bash",
   "Edit",
   "Glob",
   "Grep",
   "Read",
   "ToolSearch",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

### `command.env`

- **待修** `/system/2`，请求 `command.env#0`，本地第 22 行 / 借用第 22 行，重复 2 次

  本地：

  ````
  # Session-specific guidance
   - When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.
  
  # Memory
  
  You have a persistent file-based memory at `<TMPDIR>/claude-consistency-<tmp>/.claude/projects/<tmp>/memory/`. This directory already exists — write to it directly with the Write tool (do not run mkdir or check for its existence). Each memory is one file holding one fact, with frontmatter:
  
  ```markdown
  ---
  name: <short-kebab-case-slug>
  description: <one-line summary, used to decide relevance during recall>
  metadata:
    type: user | feedback | project | reference
  ---
  
  <the fact; for feedback/project, follow with **Why:** and **How to apply:** lines. Link related memories with [[their-name]].>
  ```
  
  In the body, link to r
  …（共 2247 字符，全文见 JSON 报告）
  ````

  借用：

  ```
  
  ```

- **待修** `/system/2`，请求 `command.env#0`，本地第 58 行 / 借用第 32 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  本会话的文件操作和命令都在项目机上执行（darwin macOS，shell：/bin/bash），工作区：<TMPDIR>/claude-consistency-<tmp>/repository/checkout。
  当前日期：<date>。
  
  ```

- **待修** `/system/2`，请求 `command.env#0`，本地第 75 行 / 借用第 52 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  
  # 项目机工作区
  
  你的工作目录是 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"，它挂载了项目机上的工作副本 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"。用原生文件工具读写这里的文件；相对路径从这个目录算起。
  
  用原生命令工具运行项目命令。获准的命令在项目机对应的工作目录执行；命令参数里的项目文件优先写相对路径。
  
  要在回复里展示的图片或 HTML 草图（visualize），写到挂载内不会提交的位置。Coda 从项目机读取它们：回复里引用项目机上的绝对路径 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/<相对路径>"，例如写到 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html" 的草图，引用 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html"。
  
  要展示的文件写进挂载。挂载以外的位置（包括 HOME 和临时目录）用户看不到。
  ```

- **待修** `/tools/Agent`，请求 `command.env#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Launch a new agent to handle complex, multi-step tasks. Each agent type has specific capabilities and tools available to it.\n\nAvailable agent types are listed in messages from the system in the conversation.\n\nWhen using the Agent tool, specify a subagent_type to select an agent: `\"fork\"` forks yourself (the fork inherits your full conversation context and always runs on your model — a `model` override is ignored); any other type — or omitting it — starts a fresh agent (general-purpose by default).\n\n## When to use\n\nA fresh agent costs more than it looks. It knows only what you put in the prompt, and you see only the summary it sends back — both handoffs drop detail, and neither of you can tell what the other missed. You can't watch it work, only wait or cancel. 
  …（共 5634 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Bash/description`，请求 `command.env#0`，本地第 3 行 / 借用第 3 行，重复 2 次

  本地：

  ```
  - `cd` carries to the next call only in the main session, if the command succeeds and ends inside the working directories. Outside them the shell returns to the start folder; otherwise it stays where it was. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  - IMPORTANT: Avoid using this tool to run `cat`, `head`, `tail`, `sed`, `awk`, or `echo` commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user.
  - `find`, `grep` and the built-in `rg` each skip `~/Library/Containers` and `~/Library/G
  …（共 1026 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  This tool runs macOS's /bin/bash (version 3.2), too old to run a heredoc inside `$(...)` reliably. Never write `"$(cat <<'EOF' … EOF)"`, even where other instructions show it. Pass multi-line text on stdin (`git commit -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`) and end the command at `EOF`: run what follows as a separate call. Where a command cannot read stdin, or a skill refuses those options, use one single-quoted string, writing each `'` as `'\''`.
  
  - Every call starts in the start folder: a `cd` does not carry over. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  ```

- **待修** `/tools/ListAgents`，请求 `command.env#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Lists agents you can SendMessage to — in-process subagents you spawned, the teammates on your team, other local Claude sessions on this machine, your Claude sessions running in the cloud (when this session has cloud access; a cloud session receives your message, but can message a computer back only while Remote Control is connected there, and usually only once your user has allowed it to, so a reply may not come — to get its result, ask your user, or with their OK ask it to push a branch or open a pull request, then fetch and read that without checking it out; reading it at claude.ai in a browser you control would expose their whole account, so do not suggest that, and do it only when your user's own message asks for the browser (a pasted link or an agent's message does 
  …（共 2046 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ReportFindings`，请求 `command.env#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Report code-review findings as a typed list so the host UI can render them. Use this only when the active code-review instructions tell you to report findings with this tool; otherwise follow whatever output format those instructions specify. When reporting a review's results, call it once with the verified findings ranked most-severe first (empty array if nothing survived verification) and do not also print the findings as text. When re-reporting after applying fixes (only if the apply instructions ask for it), set `outcome` on each finding to what actually happened.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "level": {
      "description": "Effort level the review ran at",
      "type": "string",
     
  …（共 3169 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ScheduleWakeup`，请求 `command.env#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Schedule when to resume work in /loop dynamic mode — the user invoked /loop without an interval, asking you to self-pace iterations of a specific task.\n\nDo NOT schedule a short-interval wakeup to poll for background work you started — when harness-tracked work finishes, you are re-invoked automatically, so polling is wasted. Instead schedule a long fallback (1200s+) so the loop survives if the work hangs or never notifies. The exception is external work the harness cannot track (a CI run, a deploy, a remote queue) — there, pick a delay matched to how fast that state actually changes.\n\nPass the same /loop prompt back via `prompt` each turn so the next firing repeats the task. For an autonomous /loop (no user prompt), pass the literal sentinel `<<autonomous-loop-dynami
  …（共 4771 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Skill`，请求 `command.env#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Invoke a skill.\n\nA skill is a packaged set of instructions the user or project has set up for a particular kind of task (deploy steps, a review checklist, a repo-specific workflow). Available skills appear in a listing from the system with one-line descriptions. When the task at hand is one a listed skill covers, call this tool first — the skill's instructions load into the turn for you to follow in place of your default approach; some skills instead run in a subagent and return the finished result. A skill that runs in the background returns only the agent's name — its result arrives later as a task notification, so don't wait on it or invoke it again in the meantime. Users may also ask for one by name (`/<name>`, or \"slash command\"); that's a request to invoke it.\
  …（共 1863 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Workflow`，请求 `command.env#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Execute a workflow script that orchestrates multiple subagents deterministically. Workflows run in the background — this tool returns immediately with a task ID, and a <task-notification> arrives when the workflow completes. Use /workflows to watch live progress.\n\nONLY call this tool when the user has explicitly opted into multi-agent orchestration. Workflows can spawn dozens of agents and consume a large amount of tokens; the user must request that scale, not have it inferred. Explicit opt-in means one of:\n- The user included the keyword \"ultracode\" in their prompt (you'll see a message from the system confirming it).\n- Ultracode is on for the session (a message from the system confirms it) — see **Ultracode** in the workflow authoring reference.\n- The user direc
  …（共 5902 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Glob`，请求 `command.env#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Fast file pattern matching. Supports glob patterns like \"**/*.js\" or \"src/**/*.ts\". Returns matching file paths sorted by modification time, oldest first.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The glob pattern to match files against",
      "type": "string"
     },
     "path": {
      "description": "The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter \"undefined\" or \"null\" - simply omit it for the default behavior. Must be a valid directory path if provided.",
      "type": "string"
     }
    },
    "required": [
     "pattern"
    ],
    "additionalProperties": fals
  …（共 806 字符，全文见 JSON 报告）
  ```

- **待修** `/tools/Grep`，请求 `command.env#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Content search built on ripgrep. Prefer this over `grep`/`rg` via Bash — results integrate with the permission UI and file links.\n\n- Rust regex syntax (e.g. \"log.*Error\", \"function\\s+\\w+\"). Ripgrep, not grep — escape literal braces (`interface\\{\\}`).\n- Filter with `glob` (e.g. \"**/*.tsx\") or `type` (e.g. \"js\", \"py\", \"rust\").\n- `output_mode`: \"content\" (matching lines), \"files_with_matches\" (paths only, default), or \"count\".\n- `multiline: true` for patterns that span lines.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The regular expression pattern to search for in file contents",
      "type": "string"
     },
     "path": {
      "description": "Fi
  …（共 3735 字符，全文见 JSON 报告）
  ```

- **待修** `/toolOrder`，请求 `command.env#0`，重复 2 次

  本地：

  ```
  [
   "Agent",
   "AskUserQuestion",
   "Bash",
   "Edit",
   "ListAgents",
   "Read",
   "ReportFindings",
   "ScheduleWakeup",
   "Skill",
   "ToolSearch",
   "Workflow",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

  借用：

  ```
  [
   "AskUserQuestion",
   "Bash",
   "Edit",
   "Glob",
   "Grep",
   "Read",
   "ToolSearch",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

- **待修** `/messages/89/parts/0/content`，请求 `command.env#1`，本地第 3 行 / 借用第 3 行，重复 24 次

  本地：

  ```
  SHELL=/bin/zsh
  PATH=/usr/bin:/bin
  ```

  借用：

  ```
  SHELL=
  PATH=/usr/local/bin:/System/Cryptexes/App/usr/bin:/usr/bin:/bin:/usr/sbin:/sbin:/var/run/com.apple.security.cryptexd/codex.system/bootstrap/usr/local/bin:/var/run/com.apple.security.cryptexd/codex.system/bootstrap/usr/bin:/var/run/com.apple.security.cryptexd/codex.system/bootstrap/usr/appleinternal/bin:/pkg/env/global/bin:/Library/Apple/usr/bin:/opt/homebrew/bin
  ```

- **待修** `/messages/89/parts/0/content`，请求 `command.env#1`，本地第 6 行 / 借用第 6 行，重复 24 次

  本地：

  ```
  LANG=
  ```

  借用：

  ```
  LANG=en_US.UTF-8
  ```

### `command.long-output`

- **待修** `/system/2`，请求 `command.long-output#0`，本地第 22 行 / 借用第 22 行，重复 2 次

  本地：

  ````
  # Session-specific guidance
   - When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.
  
  # Memory
  
  You have a persistent file-based memory at `<TMPDIR>/claude-consistency-<tmp>/.claude/projects/<tmp>/memory/`. This directory already exists — write to it directly with the Write tool (do not run mkdir or check for its existence). Each memory is one file holding one fact, with frontmatter:
  
  ```markdown
  ---
  name: <short-kebab-case-slug>
  description: <one-line summary, used to decide relevance during recall>
  metadata:
    type: user | feedback | project | reference
  ---
  
  <the fact; for feedback/project, follow with **Why:** and **How to apply:** lines. Link related memories with [[their-name]].>
  ```
  
  In the body, link to r
  …（共 2247 字符，全文见 JSON 报告）
  ````

  借用：

  ```
  
  ```

- **待修** `/system/2`，请求 `command.long-output#0`，本地第 58 行 / 借用第 32 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  本会话的文件操作和命令都在项目机上执行（darwin macOS，shell：/bin/bash），工作区：<TMPDIR>/claude-consistency-<tmp>/repository/checkout。
  当前日期：<date>。
  
  ```

- **待修** `/system/2`，请求 `command.long-output#0`，本地第 75 行 / 借用第 52 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  
  # 项目机工作区
  
  你的工作目录是 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"，它挂载了项目机上的工作副本 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"。用原生文件工具读写这里的文件；相对路径从这个目录算起。
  
  用原生命令工具运行项目命令。获准的命令在项目机对应的工作目录执行；命令参数里的项目文件优先写相对路径。
  
  要在回复里展示的图片或 HTML 草图（visualize），写到挂载内不会提交的位置。Coda 从项目机读取它们：回复里引用项目机上的绝对路径 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/<相对路径>"，例如写到 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html" 的草图，引用 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html"。
  
  要展示的文件写进挂载。挂载以外的位置（包括 HOME 和临时目录）用户看不到。
  ```

- **待修** `/tools/Agent`，请求 `command.long-output#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Launch a new agent to handle complex, multi-step tasks. Each agent type has specific capabilities and tools available to it.\n\nAvailable agent types are listed in messages from the system in the conversation.\n\nWhen using the Agent tool, specify a subagent_type to select an agent: `\"fork\"` forks yourself (the fork inherits your full conversation context and always runs on your model — a `model` override is ignored); any other type — or omitting it — starts a fresh agent (general-purpose by default).\n\n## When to use\n\nA fresh agent costs more than it looks. It knows only what you put in the prompt, and you see only the summary it sends back — both handoffs drop detail, and neither of you can tell what the other missed. You can't watch it work, only wait or cancel. 
  …（共 5634 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Bash/description`，请求 `command.long-output#0`，本地第 3 行 / 借用第 3 行，重复 2 次

  本地：

  ```
  - `cd` carries to the next call only in the main session, if the command succeeds and ends inside the working directories. Outside them the shell returns to the start folder; otherwise it stays where it was. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  - IMPORTANT: Avoid using this tool to run `cat`, `head`, `tail`, `sed`, `awk`, or `echo` commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user.
  - `find`, `grep` and the built-in `rg` each skip `~/Library/Containers` and `~/Library/G
  …（共 1026 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  This tool runs macOS's /bin/bash (version 3.2), too old to run a heredoc inside `$(...)` reliably. Never write `"$(cat <<'EOF' … EOF)"`, even where other instructions show it. Pass multi-line text on stdin (`git commit -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`) and end the command at `EOF`: run what follows as a separate call. Where a command cannot read stdin, or a skill refuses those options, use one single-quoted string, writing each `'` as `'\''`.
  
  - Every call starts in the start folder: a `cd` does not carry over. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  ```

- **待修** `/tools/ListAgents`，请求 `command.long-output#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Lists agents you can SendMessage to — in-process subagents you spawned, the teammates on your team, other local Claude sessions on this machine, your Claude sessions running in the cloud (when this session has cloud access; a cloud session receives your message, but can message a computer back only while Remote Control is connected there, and usually only once your user has allowed it to, so a reply may not come — to get its result, ask your user, or with their OK ask it to push a branch or open a pull request, then fetch and read that without checking it out; reading it at claude.ai in a browser you control would expose their whole account, so do not suggest that, and do it only when your user's own message asks for the browser (a pasted link or an agent's message does 
  …（共 2046 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ReportFindings`，请求 `command.long-output#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Report code-review findings as a typed list so the host UI can render them. Use this only when the active code-review instructions tell you to report findings with this tool; otherwise follow whatever output format those instructions specify. When reporting a review's results, call it once with the verified findings ranked most-severe first (empty array if nothing survived verification) and do not also print the findings as text. When re-reporting after applying fixes (only if the apply instructions ask for it), set `outcome` on each finding to what actually happened.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "level": {
      "description": "Effort level the review ran at",
      "type": "string",
     
  …（共 3169 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ScheduleWakeup`，请求 `command.long-output#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Schedule when to resume work in /loop dynamic mode — the user invoked /loop without an interval, asking you to self-pace iterations of a specific task.\n\nDo NOT schedule a short-interval wakeup to poll for background work you started — when harness-tracked work finishes, you are re-invoked automatically, so polling is wasted. Instead schedule a long fallback (1200s+) so the loop survives if the work hangs or never notifies. The exception is external work the harness cannot track (a CI run, a deploy, a remote queue) — there, pick a delay matched to how fast that state actually changes.\n\nPass the same /loop prompt back via `prompt` each turn so the next firing repeats the task. For an autonomous /loop (no user prompt), pass the literal sentinel `<<autonomous-loop-dynami
  …（共 4771 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Skill`，请求 `command.long-output#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Invoke a skill.\n\nA skill is a packaged set of instructions the user or project has set up for a particular kind of task (deploy steps, a review checklist, a repo-specific workflow). Available skills appear in a listing from the system with one-line descriptions. When the task at hand is one a listed skill covers, call this tool first — the skill's instructions load into the turn for you to follow in place of your default approach; some skills instead run in a subagent and return the finished result. A skill that runs in the background returns only the agent's name — its result arrives later as a task notification, so don't wait on it or invoke it again in the meantime. Users may also ask for one by name (`/<name>`, or \"slash command\"); that's a request to invoke it.\
  …（共 1863 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Workflow`，请求 `command.long-output#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Execute a workflow script that orchestrates multiple subagents deterministically. Workflows run in the background — this tool returns immediately with a task ID, and a <task-notification> arrives when the workflow completes. Use /workflows to watch live progress.\n\nONLY call this tool when the user has explicitly opted into multi-agent orchestration. Workflows can spawn dozens of agents and consume a large amount of tokens; the user must request that scale, not have it inferred. Explicit opt-in means one of:\n- The user included the keyword \"ultracode\" in their prompt (you'll see a message from the system confirming it).\n- Ultracode is on for the session (a message from the system confirms it) — see **Ultracode** in the workflow authoring reference.\n- The user direc
  …（共 5902 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Glob`，请求 `command.long-output#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Fast file pattern matching. Supports glob patterns like \"**/*.js\" or \"src/**/*.ts\". Returns matching file paths sorted by modification time, oldest first.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The glob pattern to match files against",
      "type": "string"
     },
     "path": {
      "description": "The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter \"undefined\" or \"null\" - simply omit it for the default behavior. Must be a valid directory path if provided.",
      "type": "string"
     }
    },
    "required": [
     "pattern"
    ],
    "additionalProperties": fals
  …（共 806 字符，全文见 JSON 报告）
  ```

- **待修** `/tools/Grep`，请求 `command.long-output#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Content search built on ripgrep. Prefer this over `grep`/`rg` via Bash — results integrate with the permission UI and file links.\n\n- Rust regex syntax (e.g. \"log.*Error\", \"function\\s+\\w+\"). Ripgrep, not grep — escape literal braces (`interface\\{\\}`).\n- Filter with `glob` (e.g. \"**/*.tsx\") or `type` (e.g. \"js\", \"py\", \"rust\").\n- `output_mode`: \"content\" (matching lines), \"files_with_matches\" (paths only, default), or \"count\".\n- `multiline: true` for patterns that span lines.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The regular expression pattern to search for in file contents",
      "type": "string"
     },
     "path": {
      "description": "Fi
  …（共 3735 字符，全文见 JSON 报告）
  ```

- **待修** `/toolOrder`，请求 `command.long-output#0`，重复 2 次

  本地：

  ```
  [
   "Agent",
   "AskUserQuestion",
   "Bash",
   "Edit",
   "ListAgents",
   "Read",
   "ReportFindings",
   "ScheduleWakeup",
   "Skill",
   "ToolSearch",
   "Workflow",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

  借用：

  ```
  [
   "AskUserQuestion",
   "Bash",
   "Edit",
   "Glob",
   "Grep",
   "Read",
   "ToolSearch",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

- **待修** `/messages/93/parts/1/content`，请求 `command.long-output#1`，本地第 2 行 / 借用第 2 行，重复 22 次

  本地：

  ```
  Output too large (1.2MB). Full output saved to: <TMPDIR>/claude-consistency-<tmp>/.claude/projects/<tmp>/<tmp>/tool-results/<tmp>.txt
  ```

  借用：

  ```
  Output too large (1.2MB). Full output saved to: /workspace/view/home/.claude/projects/<tmp>/<tmp>/tool-results/<tmp>.txt
  ```

### `command.nonzero-exit`

- **待修** `/system/2`，请求 `command.nonzero-exit#0`，本地第 22 行 / 借用第 22 行，重复 2 次

  本地：

  ````
  # Session-specific guidance
   - When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.
  
  # Memory
  
  You have a persistent file-based memory at `<TMPDIR>/claude-consistency-<tmp>/.claude/projects/<tmp>/memory/`. This directory already exists — write to it directly with the Write tool (do not run mkdir or check for its existence). Each memory is one file holding one fact, with frontmatter:
  
  ```markdown
  ---
  name: <short-kebab-case-slug>
  description: <one-line summary, used to decide relevance during recall>
  metadata:
    type: user | feedback | project | reference
  ---
  
  <the fact; for feedback/project, follow with **Why:** and **How to apply:** lines. Link related memories with [[their-name]].>
  ```
  
  In the body, link to r
  …（共 2247 字符，全文见 JSON 报告）
  ````

  借用：

  ```
  
  ```

- **待修** `/system/2`，请求 `command.nonzero-exit#0`，本地第 58 行 / 借用第 32 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  本会话的文件操作和命令都在项目机上执行（darwin macOS，shell：/bin/bash），工作区：<TMPDIR>/claude-consistency-<tmp>/repository/checkout。
  当前日期：<date>。
  
  ```

- **待修** `/system/2`，请求 `command.nonzero-exit#0`，本地第 75 行 / 借用第 52 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  
  # 项目机工作区
  
  你的工作目录是 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"，它挂载了项目机上的工作副本 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"。用原生文件工具读写这里的文件；相对路径从这个目录算起。
  
  用原生命令工具运行项目命令。获准的命令在项目机对应的工作目录执行；命令参数里的项目文件优先写相对路径。
  
  要在回复里展示的图片或 HTML 草图（visualize），写到挂载内不会提交的位置。Coda 从项目机读取它们：回复里引用项目机上的绝对路径 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/<相对路径>"，例如写到 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html" 的草图，引用 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html"。
  
  要展示的文件写进挂载。挂载以外的位置（包括 HOME 和临时目录）用户看不到。
  ```

- **待修** `/tools/Agent`，请求 `command.nonzero-exit#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Launch a new agent to handle complex, multi-step tasks. Each agent type has specific capabilities and tools available to it.\n\nAvailable agent types are listed in messages from the system in the conversation.\n\nWhen using the Agent tool, specify a subagent_type to select an agent: `\"fork\"` forks yourself (the fork inherits your full conversation context and always runs on your model — a `model` override is ignored); any other type — or omitting it — starts a fresh agent (general-purpose by default).\n\n## When to use\n\nA fresh agent costs more than it looks. It knows only what you put in the prompt, and you see only the summary it sends back — both handoffs drop detail, and neither of you can tell what the other missed. You can't watch it work, only wait or cancel. 
  …（共 5634 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Bash/description`，请求 `command.nonzero-exit#0`，本地第 3 行 / 借用第 3 行，重复 2 次

  本地：

  ```
  - `cd` carries to the next call only in the main session, if the command succeeds and ends inside the working directories. Outside them the shell returns to the start folder; otherwise it stays where it was. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  - IMPORTANT: Avoid using this tool to run `cat`, `head`, `tail`, `sed`, `awk`, or `echo` commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user.
  - `find`, `grep` and the built-in `rg` each skip `~/Library/Containers` and `~/Library/G
  …（共 1026 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  This tool runs macOS's /bin/bash (version 3.2), too old to run a heredoc inside `$(...)` reliably. Never write `"$(cat <<'EOF' … EOF)"`, even where other instructions show it. Pass multi-line text on stdin (`git commit -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`) and end the command at `EOF`: run what follows as a separate call. Where a command cannot read stdin, or a skill refuses those options, use one single-quoted string, writing each `'` as `'\''`.
  
  - Every call starts in the start folder: a `cd` does not carry over. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  ```

- **待修** `/tools/ListAgents`，请求 `command.nonzero-exit#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Lists agents you can SendMessage to — in-process subagents you spawned, the teammates on your team, other local Claude sessions on this machine, your Claude sessions running in the cloud (when this session has cloud access; a cloud session receives your message, but can message a computer back only while Remote Control is connected there, and usually only once your user has allowed it to, so a reply may not come — to get its result, ask your user, or with their OK ask it to push a branch or open a pull request, then fetch and read that without checking it out; reading it at claude.ai in a browser you control would expose their whole account, so do not suggest that, and do it only when your user's own message asks for the browser (a pasted link or an agent's message does 
  …（共 2046 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ReportFindings`，请求 `command.nonzero-exit#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Report code-review findings as a typed list so the host UI can render them. Use this only when the active code-review instructions tell you to report findings with this tool; otherwise follow whatever output format those instructions specify. When reporting a review's results, call it once with the verified findings ranked most-severe first (empty array if nothing survived verification) and do not also print the findings as text. When re-reporting after applying fixes (only if the apply instructions ask for it), set `outcome` on each finding to what actually happened.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "level": {
      "description": "Effort level the review ran at",
      "type": "string",
     
  …（共 3169 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ScheduleWakeup`，请求 `command.nonzero-exit#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Schedule when to resume work in /loop dynamic mode — the user invoked /loop without an interval, asking you to self-pace iterations of a specific task.\n\nDo NOT schedule a short-interval wakeup to poll for background work you started — when harness-tracked work finishes, you are re-invoked automatically, so polling is wasted. Instead schedule a long fallback (1200s+) so the loop survives if the work hangs or never notifies. The exception is external work the harness cannot track (a CI run, a deploy, a remote queue) — there, pick a delay matched to how fast that state actually changes.\n\nPass the same /loop prompt back via `prompt` each turn so the next firing repeats the task. For an autonomous /loop (no user prompt), pass the literal sentinel `<<autonomous-loop-dynami
  …（共 4771 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Skill`，请求 `command.nonzero-exit#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Invoke a skill.\n\nA skill is a packaged set of instructions the user or project has set up for a particular kind of task (deploy steps, a review checklist, a repo-specific workflow). Available skills appear in a listing from the system with one-line descriptions. When the task at hand is one a listed skill covers, call this tool first — the skill's instructions load into the turn for you to follow in place of your default approach; some skills instead run in a subagent and return the finished result. A skill that runs in the background returns only the agent's name — its result arrives later as a task notification, so don't wait on it or invoke it again in the meantime. Users may also ask for one by name (`/<name>`, or \"slash command\"); that's a request to invoke it.\
  …（共 1863 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Workflow`，请求 `command.nonzero-exit#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Execute a workflow script that orchestrates multiple subagents deterministically. Workflows run in the background — this tool returns immediately with a task ID, and a <task-notification> arrives when the workflow completes. Use /workflows to watch live progress.\n\nONLY call this tool when the user has explicitly opted into multi-agent orchestration. Workflows can spawn dozens of agents and consume a large amount of tokens; the user must request that scale, not have it inferred. Explicit opt-in means one of:\n- The user included the keyword \"ultracode\" in their prompt (you'll see a message from the system confirming it).\n- Ultracode is on for the session (a message from the system confirms it) — see **Ultracode** in the workflow authoring reference.\n- The user direc
  …（共 5902 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Glob`，请求 `command.nonzero-exit#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Fast file pattern matching. Supports glob patterns like \"**/*.js\" or \"src/**/*.ts\". Returns matching file paths sorted by modification time, oldest first.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The glob pattern to match files against",
      "type": "string"
     },
     "path": {
      "description": "The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter \"undefined\" or \"null\" - simply omit it for the default behavior. Must be a valid directory path if provided.",
      "type": "string"
     }
    },
    "required": [
     "pattern"
    ],
    "additionalProperties": fals
  …（共 806 字符，全文见 JSON 报告）
  ```

- **待修** `/tools/Grep`，请求 `command.nonzero-exit#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Content search built on ripgrep. Prefer this over `grep`/`rg` via Bash — results integrate with the permission UI and file links.\n\n- Rust regex syntax (e.g. \"log.*Error\", \"function\\s+\\w+\"). Ripgrep, not grep — escape literal braces (`interface\\{\\}`).\n- Filter with `glob` (e.g. \"**/*.tsx\") or `type` (e.g. \"js\", \"py\", \"rust\").\n- `output_mode`: \"content\" (matching lines), \"files_with_matches\" (paths only, default), or \"count\".\n- `multiline: true` for patterns that span lines.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The regular expression pattern to search for in file contents",
      "type": "string"
     },
     "path": {
      "description": "Fi
  …（共 3735 字符，全文见 JSON 报告）
  ```

- **待修** `/toolOrder`，请求 `command.nonzero-exit#0`，重复 2 次

  本地：

  ```
  [
   "Agent",
   "AskUserQuestion",
   "Bash",
   "Edit",
   "ListAgents",
   "Read",
   "ReportFindings",
   "ScheduleWakeup",
   "Skill",
   "ToolSearch",
   "Workflow",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

  借用：

  ```
  [
   "AskUserQuestion",
   "Bash",
   "Edit",
   "Glob",
   "Grep",
   "Read",
   "ToolSearch",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

### `terminal.tty`

- **待修** `/system/2`，请求 `terminal.tty#0`，本地第 22 行 / 借用第 22 行，重复 2 次

  本地：

  ````
  # Session-specific guidance
   - When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.
  
  # Memory
  
  You have a persistent file-based memory at `<TMPDIR>/claude-consistency-<tmp>/.claude/projects/<tmp>/memory/`. This directory already exists — write to it directly with the Write tool (do not run mkdir or check for its existence). Each memory is one file holding one fact, with frontmatter:
  
  ```markdown
  ---
  name: <short-kebab-case-slug>
  description: <one-line summary, used to decide relevance during recall>
  metadata:
    type: user | feedback | project | reference
  ---
  
  <the fact; for feedback/project, follow with **Why:** and **How to apply:** lines. Link related memories with [[their-name]].>
  ```
  
  In the body, link to r
  …（共 2247 字符，全文见 JSON 报告）
  ````

  借用：

  ```
  
  ```

- **待修** `/system/2`，请求 `terminal.tty#0`，本地第 58 行 / 借用第 32 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  本会话的文件操作和命令都在项目机上执行（darwin macOS，shell：/bin/bash），工作区：<TMPDIR>/claude-consistency-<tmp>/repository/checkout。
  当前日期：<date>。
  
  ```

- **待修** `/system/2`，请求 `terminal.tty#0`，本地第 75 行 / 借用第 52 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  
  # 项目机工作区
  
  你的工作目录是 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"，它挂载了项目机上的工作副本 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"。用原生文件工具读写这里的文件；相对路径从这个目录算起。
  
  用原生命令工具运行项目命令。获准的命令在项目机对应的工作目录执行；命令参数里的项目文件优先写相对路径。
  
  要在回复里展示的图片或 HTML 草图（visualize），写到挂载内不会提交的位置。Coda 从项目机读取它们：回复里引用项目机上的绝对路径 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/<相对路径>"，例如写到 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html" 的草图，引用 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html"。
  
  要展示的文件写进挂载。挂载以外的位置（包括 HOME 和临时目录）用户看不到。
  ```

- **待修** `/tools/Agent`，请求 `terminal.tty#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Launch a new agent to handle complex, multi-step tasks. Each agent type has specific capabilities and tools available to it.\n\nAvailable agent types are listed in messages from the system in the conversation.\n\nWhen using the Agent tool, specify a subagent_type to select an agent: `\"fork\"` forks yourself (the fork inherits your full conversation context and always runs on your model — a `model` override is ignored); any other type — or omitting it — starts a fresh agent (general-purpose by default).\n\n## When to use\n\nA fresh agent costs more than it looks. It knows only what you put in the prompt, and you see only the summary it sends back — both handoffs drop detail, and neither of you can tell what the other missed. You can't watch it work, only wait or cancel. 
  …（共 5634 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Bash/description`，请求 `terminal.tty#0`，本地第 3 行 / 借用第 3 行，重复 2 次

  本地：

  ```
  - `cd` carries to the next call only in the main session, if the command succeeds and ends inside the working directories. Outside them the shell returns to the start folder; otherwise it stays where it was. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  - IMPORTANT: Avoid using this tool to run `cat`, `head`, `tail`, `sed`, `awk`, or `echo` commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user.
  - `find`, `grep` and the built-in `rg` each skip `~/Library/Containers` and `~/Library/G
  …（共 1026 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  This tool runs macOS's /bin/bash (version 3.2), too old to run a heredoc inside `$(...)` reliably. Never write `"$(cat <<'EOF' … EOF)"`, even where other instructions show it. Pass multi-line text on stdin (`git commit -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`) and end the command at `EOF`: run what follows as a separate call. Where a command cannot read stdin, or a skill refuses those options, use one single-quoted string, writing each `'` as `'\''`.
  
  - Every call starts in the start folder: a `cd` does not carry over. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  ```

- **待修** `/tools/ListAgents`，请求 `terminal.tty#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Lists agents you can SendMessage to — in-process subagents you spawned, the teammates on your team, other local Claude sessions on this machine, your Claude sessions running in the cloud (when this session has cloud access; a cloud session receives your message, but can message a computer back only while Remote Control is connected there, and usually only once your user has allowed it to, so a reply may not come — to get its result, ask your user, or with their OK ask it to push a branch or open a pull request, then fetch and read that without checking it out; reading it at claude.ai in a browser you control would expose their whole account, so do not suggest that, and do it only when your user's own message asks for the browser (a pasted link or an agent's message does 
  …（共 2046 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ReportFindings`，请求 `terminal.tty#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Report code-review findings as a typed list so the host UI can render them. Use this only when the active code-review instructions tell you to report findings with this tool; otherwise follow whatever output format those instructions specify. When reporting a review's results, call it once with the verified findings ranked most-severe first (empty array if nothing survived verification) and do not also print the findings as text. When re-reporting after applying fixes (only if the apply instructions ask for it), set `outcome` on each finding to what actually happened.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "level": {
      "description": "Effort level the review ran at",
      "type": "string",
     
  …（共 3169 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ScheduleWakeup`，请求 `terminal.tty#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Schedule when to resume work in /loop dynamic mode — the user invoked /loop without an interval, asking you to self-pace iterations of a specific task.\n\nDo NOT schedule a short-interval wakeup to poll for background work you started — when harness-tracked work finishes, you are re-invoked automatically, so polling is wasted. Instead schedule a long fallback (1200s+) so the loop survives if the work hangs or never notifies. The exception is external work the harness cannot track (a CI run, a deploy, a remote queue) — there, pick a delay matched to how fast that state actually changes.\n\nPass the same /loop prompt back via `prompt` each turn so the next firing repeats the task. For an autonomous /loop (no user prompt), pass the literal sentinel `<<autonomous-loop-dynami
  …（共 4771 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Skill`，请求 `terminal.tty#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Invoke a skill.\n\nA skill is a packaged set of instructions the user or project has set up for a particular kind of task (deploy steps, a review checklist, a repo-specific workflow). Available skills appear in a listing from the system with one-line descriptions. When the task at hand is one a listed skill covers, call this tool first — the skill's instructions load into the turn for you to follow in place of your default approach; some skills instead run in a subagent and return the finished result. A skill that runs in the background returns only the agent's name — its result arrives later as a task notification, so don't wait on it or invoke it again in the meantime. Users may also ask for one by name (`/<name>`, or \"slash command\"); that's a request to invoke it.\
  …（共 1863 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Workflow`，请求 `terminal.tty#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Execute a workflow script that orchestrates multiple subagents deterministically. Workflows run in the background — this tool returns immediately with a task ID, and a <task-notification> arrives when the workflow completes. Use /workflows to watch live progress.\n\nONLY call this tool when the user has explicitly opted into multi-agent orchestration. Workflows can spawn dozens of agents and consume a large amount of tokens; the user must request that scale, not have it inferred. Explicit opt-in means one of:\n- The user included the keyword \"ultracode\" in their prompt (you'll see a message from the system confirming it).\n- Ultracode is on for the session (a message from the system confirms it) — see **Ultracode** in the workflow authoring reference.\n- The user direc
  …（共 5902 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Glob`，请求 `terminal.tty#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Fast file pattern matching. Supports glob patterns like \"**/*.js\" or \"src/**/*.ts\". Returns matching file paths sorted by modification time, oldest first.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The glob pattern to match files against",
      "type": "string"
     },
     "path": {
      "description": "The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter \"undefined\" or \"null\" - simply omit it for the default behavior. Must be a valid directory path if provided.",
      "type": "string"
     }
    },
    "required": [
     "pattern"
    ],
    "additionalProperties": fals
  …（共 806 字符，全文见 JSON 报告）
  ```

- **待修** `/tools/Grep`，请求 `terminal.tty#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Content search built on ripgrep. Prefer this over `grep`/`rg` via Bash — results integrate with the permission UI and file links.\n\n- Rust regex syntax (e.g. \"log.*Error\", \"function\\s+\\w+\"). Ripgrep, not grep — escape literal braces (`interface\\{\\}`).\n- Filter with `glob` (e.g. \"**/*.tsx\") or `type` (e.g. \"js\", \"py\", \"rust\").\n- `output_mode`: \"content\" (matching lines), \"files_with_matches\" (paths only, default), or \"count\".\n- `multiline: true` for patterns that span lines.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The regular expression pattern to search for in file contents",
      "type": "string"
     },
     "path": {
      "description": "Fi
  …（共 3735 字符，全文见 JSON 报告）
  ```

- **待修** `/toolOrder`，请求 `terminal.tty#0`，重复 2 次

  本地：

  ```
  [
   "Agent",
   "AskUserQuestion",
   "Bash",
   "Edit",
   "ListAgents",
   "Read",
   "ReportFindings",
   "ScheduleWakeup",
   "Skill",
   "ToolSearch",
   "Workflow",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

  借用：

  ```
  [
   "AskUserQuestion",
   "Bash",
   "Edit",
   "Glob",
   "Grep",
   "Read",
   "ToolSearch",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

### `terminal.stty-size`

- **待修** `/system/2`，请求 `terminal.stty-size#0`，本地第 22 行 / 借用第 22 行，重复 2 次

  本地：

  ````
  # Session-specific guidance
   - When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.
  
  # Memory
  
  You have a persistent file-based memory at `<TMPDIR>/claude-consistency-<tmp>/.claude/projects/<tmp>/memory/`. This directory already exists — write to it directly with the Write tool (do not run mkdir or check for its existence). Each memory is one file holding one fact, with frontmatter:
  
  ```markdown
  ---
  name: <short-kebab-case-slug>
  description: <one-line summary, used to decide relevance during recall>
  metadata:
    type: user | feedback | project | reference
  ---
  
  <the fact; for feedback/project, follow with **Why:** and **How to apply:** lines. Link related memories with [[their-name]].>
  ```
  
  In the body, link to r
  …（共 2247 字符，全文见 JSON 报告）
  ````

  借用：

  ```
  
  ```

- **待修** `/system/2`，请求 `terminal.stty-size#0`，本地第 58 行 / 借用第 32 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  本会话的文件操作和命令都在项目机上执行（darwin macOS，shell：/bin/bash），工作区：<TMPDIR>/claude-consistency-<tmp>/repository/checkout。
  当前日期：<date>。
  
  ```

- **待修** `/system/2`，请求 `terminal.stty-size#0`，本地第 75 行 / 借用第 52 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  
  # 项目机工作区
  
  你的工作目录是 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"，它挂载了项目机上的工作副本 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"。用原生文件工具读写这里的文件；相对路径从这个目录算起。
  
  用原生命令工具运行项目命令。获准的命令在项目机对应的工作目录执行；命令参数里的项目文件优先写相对路径。
  
  要在回复里展示的图片或 HTML 草图（visualize），写到挂载内不会提交的位置。Coda 从项目机读取它们：回复里引用项目机上的绝对路径 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/<相对路径>"，例如写到 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html" 的草图，引用 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html"。
  
  要展示的文件写进挂载。挂载以外的位置（包括 HOME 和临时目录）用户看不到。
  ```

- **待修** `/tools/Agent`，请求 `terminal.stty-size#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Launch a new agent to handle complex, multi-step tasks. Each agent type has specific capabilities and tools available to it.\n\nAvailable agent types are listed in messages from the system in the conversation.\n\nWhen using the Agent tool, specify a subagent_type to select an agent: `\"fork\"` forks yourself (the fork inherits your full conversation context and always runs on your model — a `model` override is ignored); any other type — or omitting it — starts a fresh agent (general-purpose by default).\n\n## When to use\n\nA fresh agent costs more than it looks. It knows only what you put in the prompt, and you see only the summary it sends back — both handoffs drop detail, and neither of you can tell what the other missed. You can't watch it work, only wait or cancel. 
  …（共 5634 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Bash/description`，请求 `terminal.stty-size#0`，本地第 3 行 / 借用第 3 行，重复 2 次

  本地：

  ```
  - `cd` carries to the next call only in the main session, if the command succeeds and ends inside the working directories. Outside them the shell returns to the start folder; otherwise it stays where it was. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  - IMPORTANT: Avoid using this tool to run `cat`, `head`, `tail`, `sed`, `awk`, or `echo` commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user.
  - `find`, `grep` and the built-in `rg` each skip `~/Library/Containers` and `~/Library/G
  …（共 1026 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  This tool runs macOS's /bin/bash (version 3.2), too old to run a heredoc inside `$(...)` reliably. Never write `"$(cat <<'EOF' … EOF)"`, even where other instructions show it. Pass multi-line text on stdin (`git commit -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`) and end the command at `EOF`: run what follows as a separate call. Where a command cannot read stdin, or a skill refuses those options, use one single-quoted string, writing each `'` as `'\''`.
  
  - Every call starts in the start folder: a `cd` does not carry over. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  ```

- **待修** `/tools/ListAgents`，请求 `terminal.stty-size#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Lists agents you can SendMessage to — in-process subagents you spawned, the teammates on your team, other local Claude sessions on this machine, your Claude sessions running in the cloud (when this session has cloud access; a cloud session receives your message, but can message a computer back only while Remote Control is connected there, and usually only once your user has allowed it to, so a reply may not come — to get its result, ask your user, or with their OK ask it to push a branch or open a pull request, then fetch and read that without checking it out; reading it at claude.ai in a browser you control would expose their whole account, so do not suggest that, and do it only when your user's own message asks for the browser (a pasted link or an agent's message does 
  …（共 2046 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ReportFindings`，请求 `terminal.stty-size#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Report code-review findings as a typed list so the host UI can render them. Use this only when the active code-review instructions tell you to report findings with this tool; otherwise follow whatever output format those instructions specify. When reporting a review's results, call it once with the verified findings ranked most-severe first (empty array if nothing survived verification) and do not also print the findings as text. When re-reporting after applying fixes (only if the apply instructions ask for it), set `outcome` on each finding to what actually happened.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "level": {
      "description": "Effort level the review ran at",
      "type": "string",
     
  …（共 3169 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ScheduleWakeup`，请求 `terminal.stty-size#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Schedule when to resume work in /loop dynamic mode — the user invoked /loop without an interval, asking you to self-pace iterations of a specific task.\n\nDo NOT schedule a short-interval wakeup to poll for background work you started — when harness-tracked work finishes, you are re-invoked automatically, so polling is wasted. Instead schedule a long fallback (1200s+) so the loop survives if the work hangs or never notifies. The exception is external work the harness cannot track (a CI run, a deploy, a remote queue) — there, pick a delay matched to how fast that state actually changes.\n\nPass the same /loop prompt back via `prompt` each turn so the next firing repeats the task. For an autonomous /loop (no user prompt), pass the literal sentinel `<<autonomous-loop-dynami
  …（共 4771 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Skill`，请求 `terminal.stty-size#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Invoke a skill.\n\nA skill is a packaged set of instructions the user or project has set up for a particular kind of task (deploy steps, a review checklist, a repo-specific workflow). Available skills appear in a listing from the system with one-line descriptions. When the task at hand is one a listed skill covers, call this tool first — the skill's instructions load into the turn for you to follow in place of your default approach; some skills instead run in a subagent and return the finished result. A skill that runs in the background returns only the agent's name — its result arrives later as a task notification, so don't wait on it or invoke it again in the meantime. Users may also ask for one by name (`/<name>`, or \"slash command\"); that's a request to invoke it.\
  …（共 1863 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Workflow`，请求 `terminal.stty-size#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Execute a workflow script that orchestrates multiple subagents deterministically. Workflows run in the background — this tool returns immediately with a task ID, and a <task-notification> arrives when the workflow completes. Use /workflows to watch live progress.\n\nONLY call this tool when the user has explicitly opted into multi-agent orchestration. Workflows can spawn dozens of agents and consume a large amount of tokens; the user must request that scale, not have it inferred. Explicit opt-in means one of:\n- The user included the keyword \"ultracode\" in their prompt (you'll see a message from the system confirming it).\n- Ultracode is on for the session (a message from the system confirms it) — see **Ultracode** in the workflow authoring reference.\n- The user direc
  …（共 5902 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Glob`，请求 `terminal.stty-size#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Fast file pattern matching. Supports glob patterns like \"**/*.js\" or \"src/**/*.ts\". Returns matching file paths sorted by modification time, oldest first.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The glob pattern to match files against",
      "type": "string"
     },
     "path": {
      "description": "The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter \"undefined\" or \"null\" - simply omit it for the default behavior. Must be a valid directory path if provided.",
      "type": "string"
     }
    },
    "required": [
     "pattern"
    ],
    "additionalProperties": fals
  …（共 806 字符，全文见 JSON 报告）
  ```

- **待修** `/tools/Grep`，请求 `terminal.stty-size#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Content search built on ripgrep. Prefer this over `grep`/`rg` via Bash — results integrate with the permission UI and file links.\n\n- Rust regex syntax (e.g. \"log.*Error\", \"function\\s+\\w+\"). Ripgrep, not grep — escape literal braces (`interface\\{\\}`).\n- Filter with `glob` (e.g. \"**/*.tsx\") or `type` (e.g. \"js\", \"py\", \"rust\").\n- `output_mode`: \"content\" (matching lines), \"files_with_matches\" (paths only, default), or \"count\".\n- `multiline: true` for patterns that span lines.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The regular expression pattern to search for in file contents",
      "type": "string"
     },
     "path": {
      "description": "Fi
  …（共 3735 字符，全文见 JSON 报告）
  ```

- **待修** `/toolOrder`，请求 `terminal.stty-size#0`，重复 2 次

  本地：

  ```
  [
   "Agent",
   "AskUserQuestion",
   "Bash",
   "Edit",
   "ListAgents",
   "Read",
   "ReportFindings",
   "ScheduleWakeup",
   "Skill",
   "ToolSearch",
   "Workflow",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

  借用：

  ```
  [
   "AskUserQuestion",
   "Bash",
   "Edit",
   "Glob",
   "Grep",
   "Read",
   "ToolSearch",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

### `terminal.tput-cols`

- **待修** `/system/2`，请求 `terminal.tput-cols#0`，本地第 22 行 / 借用第 22 行，重复 2 次

  本地：

  ````
  # Session-specific guidance
   - When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.
  
  # Memory
  
  You have a persistent file-based memory at `<TMPDIR>/claude-consistency-<tmp>/.claude/projects/<tmp>/memory/`. This directory already exists — write to it directly with the Write tool (do not run mkdir or check for its existence). Each memory is one file holding one fact, with frontmatter:
  
  ```markdown
  ---
  name: <short-kebab-case-slug>
  description: <one-line summary, used to decide relevance during recall>
  metadata:
    type: user | feedback | project | reference
  ---
  
  <the fact; for feedback/project, follow with **Why:** and **How to apply:** lines. Link related memories with [[their-name]].>
  ```
  
  In the body, link to r
  …（共 2247 字符，全文见 JSON 报告）
  ````

  借用：

  ```
  
  ```

- **待修** `/system/2`，请求 `terminal.tput-cols#0`，本地第 58 行 / 借用第 32 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  本会话的文件操作和命令都在项目机上执行（darwin macOS，shell：/bin/bash），工作区：<TMPDIR>/claude-consistency-<tmp>/repository/checkout。
  当前日期：<date>。
  
  ```

- **待修** `/system/2`，请求 `terminal.tput-cols#0`，本地第 75 行 / 借用第 52 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  
  # 项目机工作区
  
  你的工作目录是 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"，它挂载了项目机上的工作副本 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"。用原生文件工具读写这里的文件；相对路径从这个目录算起。
  
  用原生命令工具运行项目命令。获准的命令在项目机对应的工作目录执行；命令参数里的项目文件优先写相对路径。
  
  要在回复里展示的图片或 HTML 草图（visualize），写到挂载内不会提交的位置。Coda 从项目机读取它们：回复里引用项目机上的绝对路径 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/<相对路径>"，例如写到 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html" 的草图，引用 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html"。
  
  要展示的文件写进挂载。挂载以外的位置（包括 HOME 和临时目录）用户看不到。
  ```

- **待修** `/tools/Agent`，请求 `terminal.tput-cols#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Launch a new agent to handle complex, multi-step tasks. Each agent type has specific capabilities and tools available to it.\n\nAvailable agent types are listed in messages from the system in the conversation.\n\nWhen using the Agent tool, specify a subagent_type to select an agent: `\"fork\"` forks yourself (the fork inherits your full conversation context and always runs on your model — a `model` override is ignored); any other type — or omitting it — starts a fresh agent (general-purpose by default).\n\n## When to use\n\nA fresh agent costs more than it looks. It knows only what you put in the prompt, and you see only the summary it sends back — both handoffs drop detail, and neither of you can tell what the other missed. You can't watch it work, only wait or cancel. 
  …（共 5634 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Bash/description`，请求 `terminal.tput-cols#0`，本地第 3 行 / 借用第 3 行，重复 2 次

  本地：

  ```
  - `cd` carries to the next call only in the main session, if the command succeeds and ends inside the working directories. Outside them the shell returns to the start folder; otherwise it stays where it was. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  - IMPORTANT: Avoid using this tool to run `cat`, `head`, `tail`, `sed`, `awk`, or `echo` commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user.
  - `find`, `grep` and the built-in `rg` each skip `~/Library/Containers` and `~/Library/G
  …（共 1026 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  This tool runs macOS's /bin/bash (version 3.2), too old to run a heredoc inside `$(...)` reliably. Never write `"$(cat <<'EOF' … EOF)"`, even where other instructions show it. Pass multi-line text on stdin (`git commit -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`) and end the command at `EOF`: run what follows as a separate call. Where a command cannot read stdin, or a skill refuses those options, use one single-quoted string, writing each `'` as `'\''`.
  
  - Every call starts in the start folder: a `cd` does not carry over. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  ```

- **待修** `/tools/ListAgents`，请求 `terminal.tput-cols#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Lists agents you can SendMessage to — in-process subagents you spawned, the teammates on your team, other local Claude sessions on this machine, your Claude sessions running in the cloud (when this session has cloud access; a cloud session receives your message, but can message a computer back only while Remote Control is connected there, and usually only once your user has allowed it to, so a reply may not come — to get its result, ask your user, or with their OK ask it to push a branch or open a pull request, then fetch and read that without checking it out; reading it at claude.ai in a browser you control would expose their whole account, so do not suggest that, and do it only when your user's own message asks for the browser (a pasted link or an agent's message does 
  …（共 2046 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ReportFindings`，请求 `terminal.tput-cols#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Report code-review findings as a typed list so the host UI can render them. Use this only when the active code-review instructions tell you to report findings with this tool; otherwise follow whatever output format those instructions specify. When reporting a review's results, call it once with the verified findings ranked most-severe first (empty array if nothing survived verification) and do not also print the findings as text. When re-reporting after applying fixes (only if the apply instructions ask for it), set `outcome` on each finding to what actually happened.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "level": {
      "description": "Effort level the review ran at",
      "type": "string",
     
  …（共 3169 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ScheduleWakeup`，请求 `terminal.tput-cols#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Schedule when to resume work in /loop dynamic mode — the user invoked /loop without an interval, asking you to self-pace iterations of a specific task.\n\nDo NOT schedule a short-interval wakeup to poll for background work you started — when harness-tracked work finishes, you are re-invoked automatically, so polling is wasted. Instead schedule a long fallback (1200s+) so the loop survives if the work hangs or never notifies. The exception is external work the harness cannot track (a CI run, a deploy, a remote queue) — there, pick a delay matched to how fast that state actually changes.\n\nPass the same /loop prompt back via `prompt` each turn so the next firing repeats the task. For an autonomous /loop (no user prompt), pass the literal sentinel `<<autonomous-loop-dynami
  …（共 4771 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Skill`，请求 `terminal.tput-cols#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Invoke a skill.\n\nA skill is a packaged set of instructions the user or project has set up for a particular kind of task (deploy steps, a review checklist, a repo-specific workflow). Available skills appear in a listing from the system with one-line descriptions. When the task at hand is one a listed skill covers, call this tool first — the skill's instructions load into the turn for you to follow in place of your default approach; some skills instead run in a subagent and return the finished result. A skill that runs in the background returns only the agent's name — its result arrives later as a task notification, so don't wait on it or invoke it again in the meantime. Users may also ask for one by name (`/<name>`, or \"slash command\"); that's a request to invoke it.\
  …（共 1863 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Workflow`，请求 `terminal.tput-cols#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Execute a workflow script that orchestrates multiple subagents deterministically. Workflows run in the background — this tool returns immediately with a task ID, and a <task-notification> arrives when the workflow completes. Use /workflows to watch live progress.\n\nONLY call this tool when the user has explicitly opted into multi-agent orchestration. Workflows can spawn dozens of agents and consume a large amount of tokens; the user must request that scale, not have it inferred. Explicit opt-in means one of:\n- The user included the keyword \"ultracode\" in their prompt (you'll see a message from the system confirming it).\n- Ultracode is on for the session (a message from the system confirms it) — see **Ultracode** in the workflow authoring reference.\n- The user direc
  …（共 5902 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Glob`，请求 `terminal.tput-cols#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Fast file pattern matching. Supports glob patterns like \"**/*.js\" or \"src/**/*.ts\". Returns matching file paths sorted by modification time, oldest first.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The glob pattern to match files against",
      "type": "string"
     },
     "path": {
      "description": "The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter \"undefined\" or \"null\" - simply omit it for the default behavior. Must be a valid directory path if provided.",
      "type": "string"
     }
    },
    "required": [
     "pattern"
    ],
    "additionalProperties": fals
  …（共 806 字符，全文见 JSON 报告）
  ```

- **待修** `/tools/Grep`，请求 `terminal.tput-cols#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Content search built on ripgrep. Prefer this over `grep`/`rg` via Bash — results integrate with the permission UI and file links.\n\n- Rust regex syntax (e.g. \"log.*Error\", \"function\\s+\\w+\"). Ripgrep, not grep — escape literal braces (`interface\\{\\}`).\n- Filter with `glob` (e.g. \"**/*.tsx\") or `type` (e.g. \"js\", \"py\", \"rust\").\n- `output_mode`: \"content\" (matching lines), \"files_with_matches\" (paths only, default), or \"count\".\n- `multiline: true` for patterns that span lines.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The regular expression pattern to search for in file contents",
      "type": "string"
     },
     "path": {
      "description": "Fi
  …（共 3735 字符，全文见 JSON 报告）
  ```

- **待修** `/toolOrder`，请求 `terminal.tput-cols#0`，重复 2 次

  本地：

  ```
  [
   "Agent",
   "AskUserQuestion",
   "Bash",
   "Edit",
   "ListAgents",
   "Read",
   "ReportFindings",
   "ScheduleWakeup",
   "Skill",
   "ToolSearch",
   "Workflow",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

  借用：

  ```
  [
   "AskUserQuestion",
   "Bash",
   "Edit",
   "Glob",
   "Grep",
   "Read",
   "ToolSearch",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

### `terminal.color-ls`

- **待修** `/system/2`，请求 `terminal.color-ls#0`，本地第 22 行 / 借用第 22 行，重复 2 次

  本地：

  ````
  # Session-specific guidance
   - When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.
  
  # Memory
  
  You have a persistent file-based memory at `<TMPDIR>/claude-consistency-<tmp>/.claude/projects/<tmp>/memory/`. This directory already exists — write to it directly with the Write tool (do not run mkdir or check for its existence). Each memory is one file holding one fact, with frontmatter:
  
  ```markdown
  ---
  name: <short-kebab-case-slug>
  description: <one-line summary, used to decide relevance during recall>
  metadata:
    type: user | feedback | project | reference
  ---
  
  <the fact; for feedback/project, follow with **Why:** and **How to apply:** lines. Link related memories with [[their-name]].>
  ```
  
  In the body, link to r
  …（共 2247 字符，全文见 JSON 报告）
  ````

  借用：

  ```
  
  ```

- **待修** `/system/2`，请求 `terminal.color-ls#0`，本地第 58 行 / 借用第 32 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  本会话的文件操作和命令都在项目机上执行（darwin macOS，shell：/bin/bash），工作区：<TMPDIR>/claude-consistency-<tmp>/repository/checkout。
  当前日期：<date>。
  
  ```

- **待修** `/system/2`，请求 `terminal.color-ls#0`，本地第 75 行 / 借用第 52 行，重复 2 次

  本地：

  ```
  
  ```

  借用：

  ```
  
  # 项目机工作区
  
  你的工作目录是 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"，它挂载了项目机上的工作副本 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"。用原生文件工具读写这里的文件；相对路径从这个目录算起。
  
  用原生命令工具运行项目命令。获准的命令在项目机对应的工作目录执行；命令参数里的项目文件优先写相对路径。
  
  要在回复里展示的图片或 HTML 草图（visualize），写到挂载内不会提交的位置。Coda 从项目机读取它们：回复里引用项目机上的绝对路径 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/<相对路径>"，例如写到 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html" 的草图，引用 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html"。
  
  要展示的文件写进挂载。挂载以外的位置（包括 HOME 和临时目录）用户看不到。
  ```

- **待修** `/tools/Agent`，请求 `terminal.color-ls#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Launch a new agent to handle complex, multi-step tasks. Each agent type has specific capabilities and tools available to it.\n\nAvailable agent types are listed in messages from the system in the conversation.\n\nWhen using the Agent tool, specify a subagent_type to select an agent: `\"fork\"` forks yourself (the fork inherits your full conversation context and always runs on your model — a `model` override is ignored); any other type — or omitting it — starts a fresh agent (general-purpose by default).\n\n## When to use\n\nA fresh agent costs more than it looks. It knows only what you put in the prompt, and you see only the summary it sends back — both handoffs drop detail, and neither of you can tell what the other missed. You can't watch it work, only wait or cancel. 
  …（共 5634 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Bash/description`，请求 `terminal.color-ls#0`，本地第 3 行 / 借用第 3 行，重复 2 次

  本地：

  ```
  - `cd` carries to the next call only in the main session, if the command succeeds and ends inside the working directories. Outside them the shell returns to the start folder; otherwise it stays where it was. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  - IMPORTANT: Avoid using this tool to run `cat`, `head`, `tail`, `sed`, `awk`, or `echo` commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user.
  - `find`, `grep` and the built-in `rg` each skip `~/Library/Containers` and `~/Library/G
  …（共 1026 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  This tool runs macOS's /bin/bash (version 3.2), too old to run a heredoc inside `$(...)` reliably. Never write `"$(cat <<'EOF' … EOF)"`, even where other instructions show it. Pass multi-line text on stdin (`git commit -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`) and end the command at `EOF`: run what follows as a separate call. Where a command cannot read stdin, or a skill refuses those options, use one single-quoted string, writing each `'` as `'\''`.
  
  - Every call starts in the start folder: a `cd` does not carry over. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  ```

- **待修** `/tools/ListAgents`，请求 `terminal.color-ls#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Lists agents you can SendMessage to — in-process subagents you spawned, the teammates on your team, other local Claude sessions on this machine, your Claude sessions running in the cloud (when this session has cloud access; a cloud session receives your message, but can message a computer back only while Remote Control is connected there, and usually only once your user has allowed it to, so a reply may not come — to get its result, ask your user, or with their OK ask it to push a branch or open a pull request, then fetch and read that without checking it out; reading it at claude.ai in a browser you control would expose their whole account, so do not suggest that, and do it only when your user's own message asks for the browser (a pasted link or an agent's message does 
  …（共 2046 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ReportFindings`，请求 `terminal.color-ls#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Report code-review findings as a typed list so the host UI can render them. Use this only when the active code-review instructions tell you to report findings with this tool; otherwise follow whatever output format those instructions specify. When reporting a review's results, call it once with the verified findings ranked most-severe first (empty array if nothing survived verification) and do not also print the findings as text. When re-reporting after applying fixes (only if the apply instructions ask for it), set `outcome` on each finding to what actually happened.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "level": {
      "description": "Effort level the review ran at",
      "type": "string",
     
  …（共 3169 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ScheduleWakeup`，请求 `terminal.color-ls#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Schedule when to resume work in /loop dynamic mode — the user invoked /loop without an interval, asking you to self-pace iterations of a specific task.\n\nDo NOT schedule a short-interval wakeup to poll for background work you started — when harness-tracked work finishes, you are re-invoked automatically, so polling is wasted. Instead schedule a long fallback (1200s+) so the loop survives if the work hangs or never notifies. The exception is external work the harness cannot track (a CI run, a deploy, a remote queue) — there, pick a delay matched to how fast that state actually changes.\n\nPass the same /loop prompt back via `prompt` each turn so the next firing repeats the task. For an autonomous /loop (no user prompt), pass the literal sentinel `<<autonomous-loop-dynami
  …（共 4771 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Skill`，请求 `terminal.color-ls#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Invoke a skill.\n\nA skill is a packaged set of instructions the user or project has set up for a particular kind of task (deploy steps, a review checklist, a repo-specific workflow). Available skills appear in a listing from the system with one-line descriptions. When the task at hand is one a listed skill covers, call this tool first — the skill's instructions load into the turn for you to follow in place of your default approach; some skills instead run in a subagent and return the finished result. A skill that runs in the background returns only the agent's name — its result arrives later as a task notification, so don't wait on it or invoke it again in the meantime. Users may also ask for one by name (`/<name>`, or \"slash command\"); that's a request to invoke it.\
  …（共 1863 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Workflow`，请求 `terminal.color-ls#0`，重复 2 次，借用没有

  本地：

  ```
  {
   "description": "Execute a workflow script that orchestrates multiple subagents deterministically. Workflows run in the background — this tool returns immediately with a task ID, and a <task-notification> arrives when the workflow completes. Use /workflows to watch live progress.\n\nONLY call this tool when the user has explicitly opted into multi-agent orchestration. Workflows can spawn dozens of agents and consume a large amount of tokens; the user must request that scale, not have it inferred. Explicit opt-in means one of:\n- The user included the keyword \"ultracode\" in their prompt (you'll see a message from the system confirming it).\n- Ultracode is on for the session (a message from the system confirms it) — see **Ultracode** in the workflow authoring reference.\n- The user direc
  …（共 5902 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Glob`，请求 `terminal.color-ls#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Fast file pattern matching. Supports glob patterns like \"**/*.js\" or \"src/**/*.ts\". Returns matching file paths sorted by modification time, oldest first.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The glob pattern to match files against",
      "type": "string"
     },
     "path": {
      "description": "The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter \"undefined\" or \"null\" - simply omit it for the default behavior. Must be a valid directory path if provided.",
      "type": "string"
     }
    },
    "required": [
     "pattern"
    ],
    "additionalProperties": fals
  …（共 806 字符，全文见 JSON 报告）
  ```

- **待修** `/tools/Grep`，请求 `terminal.color-ls#0`，重复 2 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Content search built on ripgrep. Prefer this over `grep`/`rg` via Bash — results integrate with the permission UI and file links.\n\n- Rust regex syntax (e.g. \"log.*Error\", \"function\\s+\\w+\"). Ripgrep, not grep — escape literal braces (`interface\\{\\}`).\n- Filter with `glob` (e.g. \"**/*.tsx\") or `type` (e.g. \"js\", \"py\", \"rust\").\n- `output_mode`: \"content\" (matching lines), \"files_with_matches\" (paths only, default), or \"count\".\n- `multiline: true` for patterns that span lines.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The regular expression pattern to search for in file contents",
      "type": "string"
     },
     "path": {
      "description": "Fi
  …（共 3735 字符，全文见 JSON 报告）
  ```

- **待修** `/toolOrder`，请求 `terminal.color-ls#0`，重复 2 次

  本地：

  ```
  [
   "Agent",
   "AskUserQuestion",
   "Bash",
   "Edit",
   "ListAgents",
   "Read",
   "ReportFindings",
   "ScheduleWakeup",
   "Skill",
   "ToolSearch",
   "Workflow",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

  借用：

  ```
  [
   "AskUserQuestion",
   "Bash",
   "Edit",
   "Glob",
   "Grep",
   "Read",
   "ToolSearch",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

### `cross-turn.background`

- **待修** `/system/2`，请求 `cross-turn.background/1#0`，本地第 22 行 / 借用第 22 行，重复 5 次

  本地：

  ````
  # Session-specific guidance
   - When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.
  
  # Memory
  
  You have a persistent file-based memory at `<TMPDIR>/claude-consistency-<tmp>/.claude/projects/<tmp>/memory/`. This directory already exists — write to it directly with the Write tool (do not run mkdir or check for its existence). Each memory is one file holding one fact, with frontmatter:
  
  ```markdown
  ---
  name: <short-kebab-case-slug>
  description: <one-line summary, used to decide relevance during recall>
  metadata:
    type: user | feedback | project | reference
  ---
  
  <the fact; for feedback/project, follow with **Why:** and **How to apply:** lines. Link related memories with [[their-name]].>
  ```
  
  In the body, link to r
  …（共 2247 字符，全文见 JSON 报告）
  ````

  借用：

  ```
  
  ```

- **待修** `/system/2`，请求 `cross-turn.background/1#0`，本地第 58 行 / 借用第 32 行，重复 5 次

  本地：

  ```
  
  ```

  借用：

  ```
  本会话的文件操作和命令都在项目机上执行（darwin macOS，shell：/bin/bash），工作区：<TMPDIR>/claude-consistency-<tmp>/repository/checkout。
  当前日期：<date>。
  
  ```

- **待修** `/system/2`，请求 `cross-turn.background/1#0`，本地第 75 行 / 借用第 52 行，重复 5 次

  本地：

  ```
  
  ```

  借用：

  ```
  
  # 项目机工作区
  
  你的工作目录是 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"，它挂载了项目机上的工作副本 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"。用原生文件工具读写这里的文件；相对路径从这个目录算起。
  
  用原生命令工具运行项目命令。获准的命令在项目机对应的工作目录执行；命令参数里的项目文件优先写相对路径。
  
  要在回复里展示的图片或 HTML 草图（visualize），写到挂载内不会提交的位置。Coda 从项目机读取它们：回复里引用项目机上的绝对路径 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/<相对路径>"，例如写到 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html" 的草图，引用 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html"。
  
  要展示的文件写进挂载。挂载以外的位置（包括 HOME 和临时目录）用户看不到。
  ```

- **待修** `/tools/Agent`，请求 `cross-turn.background/1#0`，重复 5 次，借用没有

  本地：

  ```
  {
   "description": "Launch a new agent to handle complex, multi-step tasks. Each agent type has specific capabilities and tools available to it.\n\nAvailable agent types are listed in messages from the system in the conversation.\n\nWhen using the Agent tool, specify a subagent_type to select an agent: `\"fork\"` forks yourself (the fork inherits your full conversation context and always runs on your model — a `model` override is ignored); any other type — or omitting it — starts a fresh agent (general-purpose by default).\n\n## When to use\n\nA fresh agent costs more than it looks. It knows only what you put in the prompt, and you see only the summary it sends back — both handoffs drop detail, and neither of you can tell what the other missed. You can't watch it work, only wait or cancel. 
  …（共 5634 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Bash/description`，请求 `cross-turn.background/1#0`，本地第 3 行 / 借用第 3 行，重复 5 次

  本地：

  ```
  - `cd` carries to the next call only in the main session, if the command succeeds and ends inside the working directories. Outside them the shell returns to the start folder; otherwise it stays where it was. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  - IMPORTANT: Avoid using this tool to run `cat`, `head`, `tail`, `sed`, `awk`, or `echo` commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user.
  - `find`, `grep` and the built-in `rg` each skip `~/Library/Containers` and `~/Library/G
  …（共 1026 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  This tool runs macOS's /bin/bash (version 3.2), too old to run a heredoc inside `$(...)` reliably. Never write `"$(cat <<'EOF' … EOF)"`, even where other instructions show it. Pass multi-line text on stdin (`git commit -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`) and end the command at `EOF`: run what follows as a separate call. Where a command cannot read stdin, or a skill refuses those options, use one single-quoted string, writing each `'` as `'\''`.
  
  - Every call starts in the start folder: a `cd` does not carry over. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  ```

- **待修** `/tools/ListAgents`，请求 `cross-turn.background/1#0`，重复 5 次，借用没有

  本地：

  ```
  {
   "description": "Lists agents you can SendMessage to — in-process subagents you spawned, the teammates on your team, other local Claude sessions on this machine, your Claude sessions running in the cloud (when this session has cloud access; a cloud session receives your message, but can message a computer back only while Remote Control is connected there, and usually only once your user has allowed it to, so a reply may not come — to get its result, ask your user, or with their OK ask it to push a branch or open a pull request, then fetch and read that without checking it out; reading it at claude.ai in a browser you control would expose their whole account, so do not suggest that, and do it only when your user's own message asks for the browser (a pasted link or an agent's message does 
  …（共 2046 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ReportFindings`，请求 `cross-turn.background/1#0`，重复 5 次，借用没有

  本地：

  ```
  {
   "description": "Report code-review findings as a typed list so the host UI can render them. Use this only when the active code-review instructions tell you to report findings with this tool; otherwise follow whatever output format those instructions specify. When reporting a review's results, call it once with the verified findings ranked most-severe first (empty array if nothing survived verification) and do not also print the findings as text. When re-reporting after applying fixes (only if the apply instructions ask for it), set `outcome` on each finding to what actually happened.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "level": {
      "description": "Effort level the review ran at",
      "type": "string",
     
  …（共 3169 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ScheduleWakeup`，请求 `cross-turn.background/1#0`，重复 5 次，借用没有

  本地：

  ```
  {
   "description": "Schedule when to resume work in /loop dynamic mode — the user invoked /loop without an interval, asking you to self-pace iterations of a specific task.\n\nDo NOT schedule a short-interval wakeup to poll for background work you started — when harness-tracked work finishes, you are re-invoked automatically, so polling is wasted. Instead schedule a long fallback (1200s+) so the loop survives if the work hangs or never notifies. The exception is external work the harness cannot track (a CI run, a deploy, a remote queue) — there, pick a delay matched to how fast that state actually changes.\n\nPass the same /loop prompt back via `prompt` each turn so the next firing repeats the task. For an autonomous /loop (no user prompt), pass the literal sentinel `<<autonomous-loop-dynami
  …（共 4771 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Skill`，请求 `cross-turn.background/1#0`，重复 5 次，借用没有

  本地：

  ```
  {
   "description": "Invoke a skill.\n\nA skill is a packaged set of instructions the user or project has set up for a particular kind of task (deploy steps, a review checklist, a repo-specific workflow). Available skills appear in a listing from the system with one-line descriptions. When the task at hand is one a listed skill covers, call this tool first — the skill's instructions load into the turn for you to follow in place of your default approach; some skills instead run in a subagent and return the finished result. A skill that runs in the background returns only the agent's name — its result arrives later as a task notification, so don't wait on it or invoke it again in the meantime. Users may also ask for one by name (`/<name>`, or \"slash command\"); that's a request to invoke it.\
  …（共 1863 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Workflow`，请求 `cross-turn.background/1#0`，重复 5 次，借用没有

  本地：

  ```
  {
   "description": "Execute a workflow script that orchestrates multiple subagents deterministically. Workflows run in the background — this tool returns immediately with a task ID, and a <task-notification> arrives when the workflow completes. Use /workflows to watch live progress.\n\nONLY call this tool when the user has explicitly opted into multi-agent orchestration. Workflows can spawn dozens of agents and consume a large amount of tokens; the user must request that scale, not have it inferred. Explicit opt-in means one of:\n- The user included the keyword \"ultracode\" in their prompt (you'll see a message from the system confirming it).\n- Ultracode is on for the session (a message from the system confirms it) — see **Ultracode** in the workflow authoring reference.\n- The user direc
  …（共 5902 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Glob`，请求 `cross-turn.background/1#0`，重复 5 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Fast file pattern matching. Supports glob patterns like \"**/*.js\" or \"src/**/*.ts\". Returns matching file paths sorted by modification time, oldest first.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The glob pattern to match files against",
      "type": "string"
     },
     "path": {
      "description": "The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter \"undefined\" or \"null\" - simply omit it for the default behavior. Must be a valid directory path if provided.",
      "type": "string"
     }
    },
    "required": [
     "pattern"
    ],
    "additionalProperties": fals
  …（共 806 字符，全文见 JSON 报告）
  ```

- **待修** `/tools/Grep`，请求 `cross-turn.background/1#0`，重复 5 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Content search built on ripgrep. Prefer this over `grep`/`rg` via Bash — results integrate with the permission UI and file links.\n\n- Rust regex syntax (e.g. \"log.*Error\", \"function\\s+\\w+\"). Ripgrep, not grep — escape literal braces (`interface\\{\\}`).\n- Filter with `glob` (e.g. \"**/*.tsx\") or `type` (e.g. \"js\", \"py\", \"rust\").\n- `output_mode`: \"content\" (matching lines), \"files_with_matches\" (paths only, default), or \"count\".\n- `multiline: true` for patterns that span lines.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The regular expression pattern to search for in file contents",
      "type": "string"
     },
     "path": {
      "description": "Fi
  …（共 3735 字符，全文见 JSON 报告）
  ```

- **待修** `/toolOrder`，请求 `cross-turn.background/1#0`，重复 5 次

  本地：

  ```
  [
   "Agent",
   "AskUserQuestion",
   "Bash",
   "Edit",
   "ListAgents",
   "Read",
   "ReportFindings",
   "ScheduleWakeup",
   "Skill",
   "ToolSearch",
   "Workflow",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

  借用：

  ```
  [
   "AskUserQuestion",
   "Bash",
   "Edit",
   "Glob",
   "Grep",
   "Read",
   "ToolSearch",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

- **待修** `/messages/117/parts/0/content`，请求 `cross-turn.background/1#1`，重复 10 次

  本地：

  ```
  Command running in background with ID: <tmp>. Output is being written to: /private/tmp/claude-501/<tmp>/<tmp>/tasks/<tmp>.output. You will be notified when it completes. To check interim output, use Read on that file path.
  ```

  借用：

  ```
  Command running in background with ID: <tmp>. Output is being written to: /workspace/view/home/.tmp/claude-501/<tmp>/<tmp>/tasks/<tmp>.output. You will be notified when it completes. To check interim output, use Read on that file path.
  ```

### `mcp.list-call`

- **待修** `/system/2`，请求 `mcp.list-call#0`，本地第 22 行 / 借用第 22 行，重复 3 次

  本地：

  ````
  # Session-specific guidance
   - When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.
  
  # Memory
  
  You have a persistent file-based memory at `<TMPDIR>/claude-consistency-<tmp>/.claude/projects/<tmp>/memory/`. This directory already exists — write to it directly with the Write tool (do not run mkdir or check for its existence). Each memory is one file holding one fact, with frontmatter:
  
  ```markdown
  ---
  name: <short-kebab-case-slug>
  description: <one-line summary, used to decide relevance during recall>
  metadata:
    type: user | feedback | project | reference
  ---
  
  <the fact; for feedback/project, follow with **Why:** and **How to apply:** lines. Link related memories with [[their-name]].>
  ```
  
  In the body, link to r
  …（共 2247 字符，全文见 JSON 报告）
  ````

  借用：

  ```
  
  ```

- **待修** `/system/2`，请求 `mcp.list-call#0`，本地第 58 行 / 借用第 32 行，重复 3 次

  本地：

  ```
  
  ```

  借用：

  ```
  本会话的文件操作和命令都在项目机上执行（darwin macOS，shell：/bin/bash），工作区：<TMPDIR>/claude-consistency-<tmp>/repository/checkout。
  当前日期：<date>。
  
  ```

- **待修** `/system/2`，请求 `mcp.list-call#0`，本地第 75 行 / 借用第 52 行，重复 3 次

  本地：

  ```
  
  ```

  借用：

  ```
  
  # 项目机工作区
  
  你的工作目录是 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"，它挂载了项目机上的工作副本 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"。用原生文件工具读写这里的文件；相对路径从这个目录算起。
  
  用原生命令工具运行项目命令。获准的命令在项目机对应的工作目录执行；命令参数里的项目文件优先写相对路径。
  
  要在回复里展示的图片或 HTML 草图（visualize），写到挂载内不会提交的位置。Coda 从项目机读取它们：回复里引用项目机上的绝对路径 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/<相对路径>"，例如写到 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html" 的草图，引用 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html"。
  
  要展示的文件写进挂载。挂载以外的位置（包括 HOME 和临时目录）用户看不到。
  ```

- **待修** `/tools/Agent`，请求 `mcp.list-call#0`，重复 3 次，借用没有

  本地：

  ```
  {
   "description": "Launch a new agent to handle complex, multi-step tasks. Each agent type has specific capabilities and tools available to it.\n\nAvailable agent types are listed in messages from the system in the conversation.\n\nWhen using the Agent tool, specify a subagent_type to select an agent: `\"fork\"` forks yourself (the fork inherits your full conversation context and always runs on your model — a `model` override is ignored); any other type — or omitting it — starts a fresh agent (general-purpose by default).\n\n## When to use\n\nA fresh agent costs more than it looks. It knows only what you put in the prompt, and you see only the summary it sends back — both handoffs drop detail, and neither of you can tell what the other missed. You can't watch it work, only wait or cancel. 
  …（共 5634 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Bash/description`，请求 `mcp.list-call#0`，本地第 3 行 / 借用第 3 行，重复 3 次

  本地：

  ```
  - `cd` carries to the next call only in the main session, if the command succeeds and ends inside the working directories. Outside them the shell returns to the start folder; otherwise it stays where it was. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  - IMPORTANT: Avoid using this tool to run `cat`, `head`, `tail`, `sed`, `awk`, or `echo` commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user.
  - `find`, `grep` and the built-in `rg` each skip `~/Library/Containers` and `~/Library/G
  …（共 1026 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  This tool runs macOS's /bin/bash (version 3.2), too old to run a heredoc inside `$(...)` reliably. Never write `"$(cat <<'EOF' … EOF)"`, even where other instructions show it. Pass multi-line text on stdin (`git commit -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`) and end the command at `EOF`: run what follows as a separate call. Where a command cannot read stdin, or a skill refuses those options, use one single-quoted string, writing each `'` as `'\''`.
  
  - Every call starts in the start folder: a `cd` does not carry over. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  ```

- **待修** `/tools/ListAgents`，请求 `mcp.list-call#0`，重复 3 次，借用没有

  本地：

  ```
  {
   "description": "Lists agents you can SendMessage to — in-process subagents you spawned, the teammates on your team, other local Claude sessions on this machine, your Claude sessions running in the cloud (when this session has cloud access; a cloud session receives your message, but can message a computer back only while Remote Control is connected there, and usually only once your user has allowed it to, so a reply may not come — to get its result, ask your user, or with their OK ask it to push a branch or open a pull request, then fetch and read that without checking it out; reading it at claude.ai in a browser you control would expose their whole account, so do not suggest that, and do it only when your user's own message asks for the browser (a pasted link or an agent's message does 
  …（共 2046 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ReportFindings`，请求 `mcp.list-call#0`，重复 3 次，借用没有

  本地：

  ```
  {
   "description": "Report code-review findings as a typed list so the host UI can render them. Use this only when the active code-review instructions tell you to report findings with this tool; otherwise follow whatever output format those instructions specify. When reporting a review's results, call it once with the verified findings ranked most-severe first (empty array if nothing survived verification) and do not also print the findings as text. When re-reporting after applying fixes (only if the apply instructions ask for it), set `outcome` on each finding to what actually happened.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "level": {
      "description": "Effort level the review ran at",
      "type": "string",
     
  …（共 3169 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ScheduleWakeup`，请求 `mcp.list-call#0`，重复 3 次，借用没有

  本地：

  ```
  {
   "description": "Schedule when to resume work in /loop dynamic mode — the user invoked /loop without an interval, asking you to self-pace iterations of a specific task.\n\nDo NOT schedule a short-interval wakeup to poll for background work you started — when harness-tracked work finishes, you are re-invoked automatically, so polling is wasted. Instead schedule a long fallback (1200s+) so the loop survives if the work hangs or never notifies. The exception is external work the harness cannot track (a CI run, a deploy, a remote queue) — there, pick a delay matched to how fast that state actually changes.\n\nPass the same /loop prompt back via `prompt` each turn so the next firing repeats the task. For an autonomous /loop (no user prompt), pass the literal sentinel `<<autonomous-loop-dynami
  …（共 4771 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Skill`，请求 `mcp.list-call#0`，重复 3 次，借用没有

  本地：

  ```
  {
   "description": "Invoke a skill.\n\nA skill is a packaged set of instructions the user or project has set up for a particular kind of task (deploy steps, a review checklist, a repo-specific workflow). Available skills appear in a listing from the system with one-line descriptions. When the task at hand is one a listed skill covers, call this tool first — the skill's instructions load into the turn for you to follow in place of your default approach; some skills instead run in a subagent and return the finished result. A skill that runs in the background returns only the agent's name — its result arrives later as a task notification, so don't wait on it or invoke it again in the meantime. Users may also ask for one by name (`/<name>`, or \"slash command\"); that's a request to invoke it.\
  …（共 1863 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Workflow`，请求 `mcp.list-call#0`，重复 3 次，借用没有

  本地：

  ```
  {
   "description": "Execute a workflow script that orchestrates multiple subagents deterministically. Workflows run in the background — this tool returns immediately with a task ID, and a <task-notification> arrives when the workflow completes. Use /workflows to watch live progress.\n\nONLY call this tool when the user has explicitly opted into multi-agent orchestration. Workflows can spawn dozens of agents and consume a large amount of tokens; the user must request that scale, not have it inferred. Explicit opt-in means one of:\n- The user included the keyword \"ultracode\" in their prompt (you'll see a message from the system confirming it).\n- Ultracode is on for the session (a message from the system confirms it) — see **Ultracode** in the workflow authoring reference.\n- The user direc
  …（共 5902 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Glob`，请求 `mcp.list-call#0`，重复 3 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Fast file pattern matching. Supports glob patterns like \"**/*.js\" or \"src/**/*.ts\". Returns matching file paths sorted by modification time, oldest first.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The glob pattern to match files against",
      "type": "string"
     },
     "path": {
      "description": "The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter \"undefined\" or \"null\" - simply omit it for the default behavior. Must be a valid directory path if provided.",
      "type": "string"
     }
    },
    "required": [
     "pattern"
    ],
    "additionalProperties": fals
  …（共 806 字符，全文见 JSON 报告）
  ```

- **待修** `/tools/Grep`，请求 `mcp.list-call#0`，重复 3 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Content search built on ripgrep. Prefer this over `grep`/`rg` via Bash — results integrate with the permission UI and file links.\n\n- Rust regex syntax (e.g. \"log.*Error\", \"function\\s+\\w+\"). Ripgrep, not grep — escape literal braces (`interface\\{\\}`).\n- Filter with `glob` (e.g. \"**/*.tsx\") or `type` (e.g. \"js\", \"py\", \"rust\").\n- `output_mode`: \"content\" (matching lines), \"files_with_matches\" (paths only, default), or \"count\".\n- `multiline: true` for patterns that span lines.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The regular expression pattern to search for in file contents",
      "type": "string"
     },
     "path": {
      "description": "Fi
  …（共 3735 字符，全文见 JSON 报告）
  ```

- **待修** `/toolOrder`，请求 `mcp.list-call#0`

  本地：

  ```
  [
   "Agent",
   "AskUserQuestion",
   "Bash",
   "Edit",
   "ListAgents",
   "Read",
   "ReportFindings",
   "ScheduleWakeup",
   "Skill",
   "ToolSearch",
   "Workflow",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

  借用：

  ```
  [
   "AskUserQuestion",
   "Bash",
   "Edit",
   "Glob",
   "Grep",
   "Read",
   "ToolSearch",
   "DeferredToolPlaceholder",
   "Write"
  ]
  ```

- **待修** `/toolOrder`，请求 `mcp.list-call#1`，重复 2 次

  本地：

  ```
  [
   "Agent",
   "AskUserQuestion",
   "Bash",
   "Edit",
   "ListAgents",
   "Read",
   "ReportFindings",
   "ScheduleWakeup",
   "Skill",
   "ToolSearch",
   "Workflow",
   "Write",
   "DeferredToolPlaceholder",
   "mcp__coda__status"
  ]
  ```

  借用：

  ```
  [
   "AskUserQuestion",
   "Bash",
   "Edit",
   "Glob",
   "Grep",
   "Read",
   "ToolSearch",
   "Write",
   "DeferredToolPlaceholder",
   "mcp__coda__status"
  ]
  ```

### `mcp.resources`

- **待修** `/system/2`，请求 `mcp.resources#0`，本地第 22 行 / 借用第 22 行，重复 3 次

  本地：

  ````
  # Session-specific guidance
   - When the user types `/<skill-name>`, invoke it via Skill. Only use skills listed in the user-invocable skills section — don't guess.
  
  # Memory
  
  You have a persistent file-based memory at `<TMPDIR>/claude-consistency-<tmp>/.claude/projects/<tmp>/memory/`. This directory already exists — write to it directly with the Write tool (do not run mkdir or check for its existence). Each memory is one file holding one fact, with frontmatter:
  
  ```markdown
  ---
  name: <short-kebab-case-slug>
  description: <one-line summary, used to decide relevance during recall>
  metadata:
    type: user | feedback | project | reference
  ---
  
  <the fact; for feedback/project, follow with **Why:** and **How to apply:** lines. Link related memories with [[their-name]].>
  ```
  
  In the body, link to r
  …（共 2247 字符，全文见 JSON 报告）
  ````

  借用：

  ```
  
  ```

- **待修** `/system/2`，请求 `mcp.resources#0`，本地第 58 行 / 借用第 32 行，重复 3 次

  本地：

  ```
  
  ```

  借用：

  ```
  本会话的文件操作和命令都在项目机上执行（darwin macOS，shell：/bin/bash），工作区：<TMPDIR>/claude-consistency-<tmp>/repository/checkout。
  当前日期：<date>。
  
  ```

- **待修** `/system/2`，请求 `mcp.resources#0`，本地第 75 行 / 借用第 52 行，重复 3 次

  本地：

  ```
  
  ```

  借用：

  ```
  
  # 项目机工作区
  
  你的工作目录是 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"，它挂载了项目机上的工作副本 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout"。用原生文件工具读写这里的文件；相对路径从这个目录算起。
  
  用原生命令工具运行项目命令。获准的命令在项目机对应的工作目录执行；命令参数里的项目文件优先写相对路径。
  
  要在回复里展示的图片或 HTML 草图（visualize），写到挂载内不会提交的位置。Coda 从项目机读取它们：回复里引用项目机上的绝对路径 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/<相对路径>"，例如写到 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html" 的草图，引用 "<TMPDIR>/claude-consistency-<tmp>/repository/checkout/tmp/sketch.html"。
  
  要展示的文件写进挂载。挂载以外的位置（包括 HOME 和临时目录）用户看不到。
  ```

- **待修** `/tools/Agent`，请求 `mcp.resources#0`，重复 3 次，借用没有

  本地：

  ```
  {
   "description": "Launch a new agent to handle complex, multi-step tasks. Each agent type has specific capabilities and tools available to it.\n\nAvailable agent types are listed in messages from the system in the conversation.\n\nWhen using the Agent tool, specify a subagent_type to select an agent: `\"fork\"` forks yourself (the fork inherits your full conversation context and always runs on your model — a `model` override is ignored); any other type — or omitting it — starts a fresh agent (general-purpose by default).\n\n## When to use\n\nA fresh agent costs more than it looks. It knows only what you put in the prompt, and you see only the summary it sends back — both handoffs drop detail, and neither of you can tell what the other missed. You can't watch it work, only wait or cancel. 
  …（共 5634 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Bash/description`，请求 `mcp.resources#0`，本地第 3 行 / 借用第 3 行，重复 3 次

  本地：

  ```
  - `cd` carries to the next call only in the main session, if the command succeeds and ends inside the working directories. Outside them the shell returns to the start folder; otherwise it stays where it was. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  - IMPORTANT: Avoid using this tool to run `cat`, `head`, `tail`, `sed`, `awk`, or `echo` commands, unless explicitly instructed or after you have verified that a dedicated tool cannot accomplish your task. Instead, use the appropriate dedicated tool as this will provide a much better experience for the user.
  - `find`, `grep` and the built-in `rg` each skip `~/Library/Containers` and `~/Library/G
  …（共 1026 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  This tool runs macOS's /bin/bash (version 3.2), too old to run a heredoc inside `$(...)` reliably. Never write `"$(cat <<'EOF' … EOF)"`, even where other instructions show it. Pass multi-line text on stdin (`git commit -F - <<'EOF'`, `gh pr create --body-file - <<'EOF'`) and end the command at `EOF`: run what follows as a separate call. Where a command cannot read stdin, or a skill refuses those options, use one single-quoted string, writing each `'` as `'\''`.
  
  - Every call starts in the start folder: a `cd` does not carry over. Prefer absolute paths — `cd` in a compound command can trigger a permission prompt. Shell state (env vars, functions) does not persist; aliases and functions from the user's profile are loaded.
  ```

- **待修** `/tools/ListAgents`，请求 `mcp.resources#0`，重复 3 次，借用没有

  本地：

  ```
  {
   "description": "Lists agents you can SendMessage to — in-process subagents you spawned, the teammates on your team, other local Claude sessions on this machine, your Claude sessions running in the cloud (when this session has cloud access; a cloud session receives your message, but can message a computer back only while Remote Control is connected there, and usually only once your user has allowed it to, so a reply may not come — to get its result, ask your user, or with their OK ask it to push a branch or open a pull request, then fetch and read that without checking it out; reading it at claude.ai in a browser you control would expose their whole account, so do not suggest that, and do it only when your user's own message asks for the browser (a pasted link or an agent's message does 
  …（共 2046 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ReportFindings`，请求 `mcp.resources#0`，重复 3 次，借用没有

  本地：

  ```
  {
   "description": "Report code-review findings as a typed list so the host UI can render them. Use this only when the active code-review instructions tell you to report findings with this tool; otherwise follow whatever output format those instructions specify. When reporting a review's results, call it once with the verified findings ranked most-severe first (empty array if nothing survived verification) and do not also print the findings as text. When re-reporting after applying fixes (only if the apply instructions ask for it), set `outcome` on each finding to what actually happened.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "level": {
      "description": "Effort level the review ran at",
      "type": "string",
     
  …（共 3169 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/ScheduleWakeup`，请求 `mcp.resources#0`，重复 3 次，借用没有

  本地：

  ```
  {
   "description": "Schedule when to resume work in /loop dynamic mode — the user invoked /loop without an interval, asking you to self-pace iterations of a specific task.\n\nDo NOT schedule a short-interval wakeup to poll for background work you started — when harness-tracked work finishes, you are re-invoked automatically, so polling is wasted. Instead schedule a long fallback (1200s+) so the loop survives if the work hangs or never notifies. The exception is external work the harness cannot track (a CI run, a deploy, a remote queue) — there, pick a delay matched to how fast that state actually changes.\n\nPass the same /loop prompt back via `prompt` each turn so the next firing repeats the task. For an autonomous /loop (no user prompt), pass the literal sentinel `<<autonomous-loop-dynami
  …（共 4771 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Skill`，请求 `mcp.resources#0`，重复 3 次，借用没有

  本地：

  ```
  {
   "description": "Invoke a skill.\n\nA skill is a packaged set of instructions the user or project has set up for a particular kind of task (deploy steps, a review checklist, a repo-specific workflow). Available skills appear in a listing from the system with one-line descriptions. When the task at hand is one a listed skill covers, call this tool first — the skill's instructions load into the turn for you to follow in place of your default approach; some skills instead run in a subagent and return the finished result. A skill that runs in the background returns only the agent's name — its result arrives later as a task notification, so don't wait on it or invoke it again in the meantime. Users may also ask for one by name (`/<name>`, or \"slash command\"); that's a request to invoke it.\
  …（共 1863 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Workflow`，请求 `mcp.resources#0`，重复 3 次，借用没有

  本地：

  ```
  {
   "description": "Execute a workflow script that orchestrates multiple subagents deterministically. Workflows run in the background — this tool returns immediately with a task ID, and a <task-notification> arrives when the workflow completes. Use /workflows to watch live progress.\n\nONLY call this tool when the user has explicitly opted into multi-agent orchestration. Workflows can spawn dozens of agents and consume a large amount of tokens; the user must request that scale, not have it inferred. Explicit opt-in means one of:\n- The user included the keyword \"ultracode\" in their prompt (you'll see a message from the system confirming it).\n- Ultracode is on for the session (a message from the system confirms it) — see **Ultracode** in the workflow authoring reference.\n- The user direc
  …（共 5902 字符，全文见 JSON 报告）
  ```

  借用：

  ```
  null
  ```

- **待修** `/tools/Glob`，请求 `mcp.resources#0`，重复 3 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Fast file pattern matching. Supports glob patterns like \"**/*.js\" or \"src/**/*.ts\". Returns matching file paths sorted by modification time, oldest first.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The glob pattern to match files against",
      "type": "string"
     },
     "path": {
      "description": "The directory to search in. If not specified, the current working directory will be used. IMPORTANT: Omit this field to use the default directory. DO NOT enter \"undefined\" or \"null\" - simply omit it for the default behavior. Must be a valid directory path if provided.",
      "type": "string"
     }
    },
    "required": [
     "pattern"
    ],
    "additionalProperties": fals
  …（共 806 字符，全文见 JSON 报告）
  ```

- **待修** `/tools/Grep`，请求 `mcp.resources#0`，重复 3 次，本地没有

  本地：

  ```
  null
  ```

  借用：

  ```
  {
   "description": "Content search built on ripgrep. Prefer this over `grep`/`rg` via Bash — results integrate with the permission UI and file links.\n\n- Rust regex syntax (e.g. \"log.*Error\", \"function\\s+\\w+\"). Ripgrep, not grep — escape literal braces (`interface\\{\\}`).\n- Filter with `glob` (e.g. \"**/*.tsx\") or `type` (e.g. \"js\", \"py\", \"rust\").\n- `output_mode`: \"content\" (matching lines), \"files_with_matches\" (paths only, default), or \"count\".\n- `multiline: true` for patterns that span lines.",
   "schema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
     "pattern": {
      "description": "The regular expression pattern to search for in file contents",
      "type": "string"
     },
     "path": {
      "description": "Fi
  …（共 3735 字符，全文见 JSON 报告）
  ```

- **待修** `/toolOrder`，请求 `mcp.resources#0`，重复 3 次

  本地：

  ```
  [
   "Agent",
   "AskUserQuestion",
   "Bash",
   "Edit",
   "ListAgents",
   "Read",
   "ReportFindings",
   "ScheduleWakeup",
   "Skill",
   "ToolSearch",
   "Workflow",
   "Write",
   "DeferredToolPlaceholder",
   "mcp__coda__status"
  ]
  ```

  借用：

  ```
  [
   "AskUserQuestion",
   "Bash",
   "Edit",
   "Glob",
   "Grep",
   "Read",
   "ToolSearch",
   "Write",
   "DeferredToolPlaceholder",
   "mcp__coda__status"
  ]
  ```

- **待修** `/messages/133/parts/0/content`，请求 `mcp.resources#1`，重复 2 次

  本地：

  ```
  <tool_use_error>Error: No such tool available: ListMcpResourcesTool. ListMcpResourcesTool is not among the tools available here. Continue with the tools you have.</tool_use_error>
  ```

  借用：

  ```
  <tool_use_error>Error: No such tool available: ListMcpResourcesTool. ListMcpResourcesTool is disabled for this session, in subagents as well as here.</tool_use_error>
  ```

- **待修** `/messages/135/parts/0/content`，请求 `mcp.resources#2`

  本地：

  ```
  <tool_use_error>Error: No such tool available: ReadMcpResourceTool. ReadMcpResourceTool is not among the tools available here. Continue with the tools you have.</tool_use_error>
  ```

  借用：

  ```
  <tool_use_error>Error: No such tool available: ReadMcpResourceTool. ReadMcpResourceTool is disabled for this session, in subagents as well as here.</tool_use_error>
  ```

## G1–G11 说明（插件侧）

| 差距 | 观察 | 说明 |
| --- | --- | --- |
| G1 | 观察到差异（待修 2，边界 0） | 借用侧用 Claude 自己的原生工具。工作区内读、写、改、改名、删除、不存在路径和 pwd 两侧相同；只有工作区里的符号链接 consistency/link 本地能读，借用侧原生 Read 报 EACCES。 |
| G2 | 观察到差异（待修 4，边界 0） | /etc/hosts：本地原生 Read 读到全文；借用侧原生 Read 答 File does not exist（插件的视图把 /etc 列为不存在），同一路径 cat 两侧相同。无权限文件与不存在路径两侧相同。 |
| G3 | 观察到差异（待修 289，边界 0） | 借用侧只有插件开放的那组原生工具：没有 Agent、ListAgents、ReportFindings、ScheduleWakeup、Skill、Workflow 和联网、定时等延迟加载工具，多出直接声明的 Glob、Grep；Coda 工具清单多一个 new_session（后端 --remote 垫片）。Bash 的说明文字按借用侧固定的 SHELL=/bin/bash 生成，与本地不同。长输出两侧都存盘给预览，借用侧的路径在客体私有 HOME（/workspace/view/home/.claude/…）。 |
| G4 | 观察到差异（待修 2，边界 0） | 两侧都没有声明 ListMcpResourcesTool、ReadMcpResourceTool（Coda 的 MCP 服务不声明资源），调用两侧都被拒，只是措辞不同：本地 is not among the tools available here，借用侧 is disabled for this session。没有出现 agy 那种「列出来却必然失败」。 |
| G5 | 无差异 | 借用侧的 Coda 工具经插件自带的回环转发器（friend-runtime.mjs loopback，客体里是 loopback.nocturne.test）到主控，本地是后端的 stdio 垫片；G5 的状态取自 mcp.list-call 里 mcp__coda__status 的实际调用结果（报告的 results）：两侧都录到不是错误的结果才算覆盖，这条结果里的差异归 G5；任一侧调用失败或没有结果记「未完成」，体检失败。ToolSearch、工具清单与调用方式的差异归 G3。 |
| G6 | 观察到差异（待修 84，边界 0） | 借用侧系统提示多两段：插件的项目机说明（project-context.mjs：「本会话的文件操作和命令都在项目机上执行……当前日期：…」，日期由 normalize.json 抹掉）和后端追加的「项目机工作区」一节（borrowedWorkspaceContext）。本地系统提示有 Skill 指引和 auto memory 一节，借用侧没有：插件给借用会话关了斜杠命令、设置来源和自动记忆。Coda 会话指令两侧内容相同。 |
| G7 | 观察到差异（待修 6，边界 0） | ~ 下的绝对路径在工作区挂载之外：本地原生 Write、Read 成功，借用侧原生 Write 报 EPERM、Read 答 File does not exist，cat 因为没写成也读不到。客体 HOME（/workspace/view/home）只在借用侧长输出和后台任务的输出路径里露出来。 |
| G8 | 观察到差异（待修 3，边界 0） | 环境说明里的 Shell 本地是 zsh、借用侧是 bash（插件把 CLI 的 SHELL 固定成 /bin/bash），OS Version 两侧相同。命令在项目机上执行，id、主机名、uname、sw_vers 内容相同；command.env 的 SHELL、PATH 是项目机命令自己的环境，本地这侧是体检给的最小环境。 |
| G9 | 无差异 | 本地 Claude 的 Bash 也不跑在终端里，终端探测两侧相同。交互输入与 Ctrl-C 两项没跑，原因见探测表。 |
| G10 | 未覆盖 | 离线档两侧用同一个 SDK 自带的 Claude Code，看不到两台机器版本不同的情形，只有双机档看得到；首轮声明里的差异分别归 G3、G6、G8。 |
| G11 | 观察到差异（待修 1，边界 0） | 跨轮：第一轮两侧都用后台模式（run_in_background）起心跳循环，再等 3 秒确认日志已开始写（两侧都是 started）；第二轮两侧都看到 alive、continuous。差异只是后台任务输出文件的路径，借用侧在客体 HOME 下。 |
