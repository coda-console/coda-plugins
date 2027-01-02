# Coda 官方插件仓约定

本仓维护 `@coda-console/*` 官方外部插件：每个子包在 `plugins/<name>/`，各自独立版本号与发布；根 `package.json` 只是测试根（私有）。

## 改插件前后

- 改任一 `plugins/<name>/`，必须在同一 PR 递增该子包 `package.json` 的版本号（有 `package-lock.json` 的同步根 `version`）；CI 的 `node scripts/check-versions.mjs origin/<目标分支>` 强制校验。
- `plugin-check` 每版检查插件版本、清单和插件内的流程与能力，按提交改动选测。GitHub PR CI 默认跑全量测试，仅对根 `AGENTS.md`、`.coda/review.md` 中一份或两份的普通文本修改免跑分片。
- [本地测试](README.md#开发)按需运行。同一工作树一次只跑一轮，提示有测试在跑时等它结束，不要另起进程绕过互斥。
- 插件目录里的 `README.md` 是该插件的现行说明，行为变化同步写进去。

## 选接入方式

- 插件联动用协议 `events` 和 `coda.on`，发布用 `coda.emit`、流程 `publish-event` 或 `coda event`。不另建持久事件总线。
- 页面走已有的 `window.coda` 授权桥与 `coda-view://record/…`。业务留在插件，数据按归属存放，不要求宿主增加专用路由、页面桥或主库表列。
- 页面上会改东西的动作登记成协议操作，用 `coda.call` 调。没走协议的存量冻在 `scripts/page-writes.txt`，只许减少，由 `node scripts/page-writes.mjs origin/<目标分支>` 检查。
- 本人批准走 `userOnly` 卡或控制面待签链，Agent 不代答。
- 多仓开发按改动查 `self/.coda/construction-rules.md`，独立检出见 [Coda 开发边界](https://github.com/coda-console/coda-env/blob/main/.coda/construction-rules.md)。扩大骨架先交维护者决定，禁止项不可预批。
