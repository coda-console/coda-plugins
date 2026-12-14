---
name: host-slots
description: 项目或脚本确需互斥时，如何使用 run-held、流程步骤的 coda:group="host" 和 host-sim。写占名额的流程步骤、项目脚本，或 host-sim 报错时读。
---

# 宿主资源的名额

这台机器的 Coda 后端实例有一组名额（并发组 `host`，容量是插件设置「名额数」，写在插件给出的组记录里，整台后端只有这一个值），供需要互斥的命令共用。

## 会话里

编译（包括 Xcode 构建）和模拟器命令默认直接执行。只有项目明确要求互斥，或脚本用 `host-sim` 要求构建或模拟器名额时，才显式使用 `run-held`。

- 用 `workflow_run` 调用能力 `run-held`，
  `inputs` 给 `command`（整条命令，由 `$SHELL -c` 执行）与 `cwd`（绝对路径，一般是你的工作目录），用模拟器另给 `what` 为 `模拟器`。命令只在这台排队、在这台跑。
- 总时限从命令启动开始计时，不含排队：`what=模拟器` 默认 60 分钟，其余默认 30 分钟。
  长批次在 `inputs` 显式给 `timeoutMinutes: 120` 等正数调高（最多 1440 分钟；0 按种类默认）。
  超时由 run-held 停下整组进程（先 TERM，5 分钟后 KILL），收尾后才释放名额。
- `idleMinutes` 默认 10 分钟，从命令启动起，stdout 或 stderr 每次有新输出就重新计时；连续到限无输出即失败，先向整组进程发送 TERM（连同命令另起进程组的子进程，如 `swift build` 的编译器），最多留 5 分钟收尾。可在 `inputs` 设 `idleMinutes: 30` 调高，或 `idleMinutes: 0` 关闭（总时限仍生效）。失败结果与会话通知区分「执行超过总时限」「N 分钟无输出」「命令非零退出（退出码 N）」；输出 `failure_reason` 记录原因。

- 排队与执行由 Coda 管：结束得快就随这次调用返回结果，否则结果之后送回会话；调用先返回了，命令照常执行，要停用 `workflow_cancel`。
  命令失败这次调用也失败，结果带着输出的末尾，`exit_code` 是命令的退出码。
- 原生子 Agent 不能调用 `run-held`：把这一步交回主 Agent，或由主 Agent 用 `spawn` 派一个 Coda 子会话。

## 流程步骤里

- 只在需要互斥的步骤上写 `coda:group="host"`：

  ```xml
  <scriptTask id="build" name="构建" scriptFormat="bash" coda:group="host" coda:timeout="60">
    <script>bash scripts/build-ios.sh</script>
  </scriptTask>
  ```

- 步骤里再调 `host-sim` 会沿用这份名额；没占着组 `host` 的步骤调用 `host-sim` 会被拒绝。

## 无人值守构建

会话和流程里的命令无人值守，任何钥匙串授权框都没人点。项目构建脚本须让 SwiftPM 不读钥匙串：`xcodebuild` 加 `-packageAuthorizationProvider netrc`，`swift build/run/test/package` 加 `--disable-keychain`。签名按 `apple-signing` skill 使用私钥文件，不经钥匙串。

run-held 因无输出或总时限失败时，失败原因里如果带钥匙串授权框提示，就先处理授权框或改构建脚本。

## 项目脚本经 host-sim 排队

- `host-sim run --kind build|simulator -- <命令> [参数…]`：已在名额里（持锁执行的命令带 `HOST_SIM_LEASE`，占着组 `host` 的步骤带 `CODA_GROUPS`）就直接执行，
  执行的命令带上 `HOST_SIM_LEASE`；在会话里不在名额中调用时拒绝（退出码 2），提示改用 `run-held`。
- 常见写法：脚本开头用 `host-sim check` 看是否已在名额里，不在就经 `host-sim run` 重新执行自己，这样在会话里整条交给 `run-held`、在步骤里写 `coda:group="host"` 都能跑：

  ```sh
  host-sim check --kind build 2>/dev/null || exec host-sim run --kind build -- bash "$0" "$@"
  ```

  不要只看 `HOST_SIM_LEASE` 是否为空：测试机上执行的命令也带它（`coda-run:<设备名>`），那占的是测试机，不是构建名额。

- `host-sim check --kind build|simulator`：在名额里退出码 0。
- `host-sim bind <udid>`：登记命令建的模拟器；持锁执行在命令结束时删掉它，被强杀留下的由定时「清点模拟器」在确认归属运行及收尾已结束后删除。
  清点不占名额；使用中、归属未知或旧版无运行 ID 的登记会跳过并记日志。
- `--kind <设备名>`（如 `iphone-testbed`）交给测试机插件，见那个插件的 Skill `testbed`。
