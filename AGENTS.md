# Coda 官方插件仓约定

本仓维护 `@coda-console/*` 官方外部插件：每个子包在 `plugins/<name>/`，各自独立版本号与发布；根 `package.json` 只是测试根（私有）。

## 改插件前后

- 改任一 `plugins/<name>/`，必须在同一 PR 递增该子包 `package.json` 的版本号（有 `package-lock.json` 的同步根 `version`）；CI 的 `node scripts/check-versions.mjs origin/<目标分支>` 强制校验。
- 提交前跑 `npm test` 和 `node scripts/check-plugins.mjs`（清单与工作流静态校验）。前者按与 `origin/main` 分叉以来的提交和本地改动选测试，含暂存、未暂存、未跟踪文件。改了 `.bpmn` 另用 `workflow_check` 或 `coda plugin check` 过一遍。
- `check` 挂点的 `.coda/workflows/plugin-check.bpmn` 自动检查插件版本、清单与工作流，执行 `node scripts/ci-tests.mjs --changed origin/main`，只看提交。本地和挂点检查都跑改动涉及插件的测试和改动的独立测试文件，develop 组和需要 Pi、agy 的独立测试留给 PR CI。
- 全量测试交给 GitHub PR CI。确需本地全量复跑时用 `npm run test:all`。同一工作树一次只跑一轮，提示有测试在跑时等它结束，不要另起进程绕过互斥。
- 插件目录里的 `README.md` 是该插件的现行说明，行为变化同步写进去。

## 选接入方式

- 插件联动用协议 `events` 和 `coda.on`，发布用 `coda.emit`、流程 `publish-event` 或 `coda event`。不另建持久事件总线。
- 页面走已有的 `window.coda` 授权桥与 `coda-view://record/…`。业务留在插件，数据按归属存放，不要求宿主增加专用路由、页面桥或主库表列。
- 本人批准走 `userOnly` 卡或控制面待签链，Agent 不代答。
- 多仓开发按改动查 `self/.coda/construction-rules.md`，独立检出见 [Coda 开发边界](https://github.com/coda-console/coda-env/blob/main/.coda/construction-rules.md)。扩大骨架先交维护者决定，禁止项不可预批。
