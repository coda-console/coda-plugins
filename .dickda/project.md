# Project Facts

coda-plugins：Coda 官方插件仓库。插件在 `plugins/<id>/`，各自发布为 `@coda-console/<id>`；测试在 `test/plugins/<id>/`，由仓库根统一跑。
无构建步骤（纯 ESM，Node ≥ 24），没有类型检查器；改了哪个插件就要升哪个插件的 `version`。

## Build & Static Check Commands

```sh
npm ci && node scripts/install-plugins.mjs      # 根依赖与各插件自己的依赖（测试与静态校验都要）
node scripts/check-plugins.mjs                  # 全部插件的清单与工作流静态校验
node scripts/check-versions.mjs origin/main     # 改动过的插件都升了版本
coda plugin check plugins/memory                # Coda 宿主收不收这个插件（清单、来源）
node scripts/check-plugin-runtime.mjs plugins/memory --module # 再加载模块，核对它登记的操作与清单一致
dickda lint                                     # L2：.dickda/lints/*.mjs，毫秒级
node .dickda/lints/memory-architecture.mjs --self-test [--verbose]   # 规则自检：种入违规，逐条确认被对应的规则抓到
```

CI（`.github/workflows/ci.yml`）先跑 `check-versions`（仅 PR）、`npm ci` 和 `check-plugins`，再分组并行跑 `npm test` 的全部测试，各组独立执行 `npm ci` 和 `install-plugins`。main 的发布流程复用这套 CI。

## Verification & UI Preview Commands

memory 0.2.0 的 L3 命令，按这个顺序全部通过才算验收：

```sh
npm ci && node scripts/install-plugins.mjs
node --import ./test/coda-view-loader.mjs --test 'test/plugins/memory/*.test.mjs'
npm test
node scripts/check-plugins.mjs
node scripts/check-versions.mjs origin/main
coda plugin check plugins/memory && node scripts/check-plugin-runtime.mjs plugins/memory --module
for i in $(seq 25); do node --test test/plugins/memory/service.test.mjs || exit 1; done   # 并发用例连续 25 次
```

它们落在三处，`dickda verify --track code` 会依次全跑：

| 位置 | 内容 | 时限 |
| --- | --- | --- |
| `.dickda/verifiers/memory-code.sh` | 上面除全仓 `npm test` 之外的全部，外加 L2 规则与规则自检、「memory 的测试里不许留 todo / skip」、cover 黄金表 | 180 秒 |
| `.dickda/verifiers/memory-cover-golden.mjs` | `cover` 与上游黄金表逐块相等（13700 项） | 180 秒 |
| `.dickda/project.json` 的 `verifyCommands` | `npm ci`、`install-plugins`、全仓 `npm test` | 300 秒 |

- 全仓 `npm test` 的基线约 150–180 秒（2026-11-29，本机三次实测 148、172、182 秒，两千多个测试），所以放不进 180 秒的脚本，单独放在 `verifyCommands`。机器很忙时可能超过 300 秒，那是超时不是红灯：手工重跑 `npm test` 看原始输出。
- 骨架阶段（A1 之后、Builder 之前）`memory-code.sh` 与 `memory-cover-golden.mjs` 是红灯：占位测试还在、`cover` 还没实现。`npm test` 与 `dickda lint` 是绿的。
- Agent/UI 盲测规约在 `.dickda/verifiers/memory-agent.md`（7 个场景，`dickda verify --track agent`）；需要装好本分支 memory 插件的 Coda 和一个空的临时研究仓。
- 黄金表的来历可以复核：`python3 -I .dickda/verifiers/gen-cover-golden.py --check` 按提交号下载上游 `memo`、核对 SHA-256、重新生成并与仓库里的文件逐字节比较（约 1 分钟，要联网）。

## Protected / Do-Not-Modify Paths

对 Builder 锁定，撞上了就改实现；确实要改，退回 Lead 重派 Architect：

- `.dickda/lints/`、`.dickda/verifiers/`
- `test/plugins/memory/fixtures/cover-golden.json`、`test/plugins/memory/architecture.test.mjs`
- `plugins/memory/lib/optmem.mjs`、`lib/store.mjs`、`lib/service.mjs` 的导出集合与参数表（R7 逐字核对）；`lib/definitions.mjs` 的导出名（R7 核对）与取值
- `plugins/memory/package.json`、`lib/settings.mjs`、`lib/queue.mjs`（A1 定稿，不在任何 Builder 的 Work Order 里）

删除清单里的文件名不要复用（R3 会拦）：`plugins/memory/` 下的 `scripts/setup.mjs`、`scripts/sync-project.mjs`、`lib/mnemon.mjs`、`lib/card.mjs`、`lib/repo-cards.mjs`、`lib/sync.mjs`、`.coda/`；`test/plugins/memory/` 下的 `card/mnemon/repo-cards/sync.test.mjs`、`fake-mnemon.mjs`、`lock-child.mjs`（并发子进程脚本另起名字）。
