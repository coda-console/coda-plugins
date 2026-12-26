# Coda 官方插件仓约定

本仓维护 `@coda-console/*` 官方外部插件：每个子包在 `plugins/<name>/`，各自独立版本号与发布；根 `package.json` 只是测试根（私有）。

## 改插件前后

- 改任一 `plugins/<name>/`，必须在同一 PR 递增该子包 `package.json` 的版本号（有 `package-lock.json` 的同步根 `version`）；CI 的 `node scripts/check-versions.mjs origin/<目标分支>` 强制校验。
- 提交前跑 `npm test` 和 `node scripts/check-plugins.mjs`（清单与工作流静态校验）。前者按与 `origin/main` 分叉以来的提交和本地改动选测试，含暂存、未暂存、未跟踪文件。改了 `.bpmn` 另用 `workflow_check` 或 `coda plugin check` 过一遍。
- 块阶段的 `.coda/workflows/plugin-check.bpmn` 自动检查插件版本、清单与工作流，执行 `node scripts/ci-tests.mjs --changed origin/main`，只看提交。本地和块检查都跑改动涉及插件的测试和改动的独立测试文件，develop 组和需要 Pi、agy 的独立测试留给 PR CI。
- 全量测试交给 GitHub PR CI。确需本地全量复跑时用 `npm run test:all`。同一工作树一次只跑一轮，提示有测试在跑时等它结束，不要另起进程绕过互斥。
- 插件目录里的 `README.md` 是该插件的现行说明，行为变化同步写进去。

## 架构演进与日常开发守则

- 开工五问：① 哪个提供方实现？② 走哪个协议的记录或操作？③ 谁是持有机？④ 当前走哪个已上线搭桥入口？⑤ 将来在哪个里程碑替换哪层薄接缝？
- 日常功能 PR 五项纪律：`base-business-words`、业务 `http-routes`、无预算主库 `storage-columns`、`api-surface` 下业务专用 `window.coda.*` 条目均零新增；`cross-owner-refs`、`cross-owner-writes` 零上升，`cross-owner-methods`、`cross-owner-schema` 保持 0。
- 插件侧落地：不建私有持久事件总线（事件用协议 `events` 与流程 `publish-event` 或会话命令 `coda event`，订阅用 `coda.on`）；不加业务专用 `window.coda.*` 桥，页面走既有 `window.coda` 授权桥与 `coda-view://record/…`；必须本人批准的走产生 `userOnly` 卡的批准链或原控制面待签链，不让 Agent 代批。
- 确需预批骨架额度的里程碑 PR，在开工时经 `develop-contract` 锁定契约，或填写 `develop` 的 `checkContract`、`simple` / `develop-reflect` 的 `contract` 可选输入，将含 `approved.skeleton` 的契约原文透传给项目 `check` 挂点。
- 多仓环境开发时先查 `self/.coda/construction-rules.md` 的单点状态牌与五类需求合法搭桥入口；单仓独立开发按本段执行，正本见 [coda-env 施工活路牌](https://github.com/coda-console/coda-env/blob/main/.coda/construction-rules.md)。
