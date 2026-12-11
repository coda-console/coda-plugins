#!/usr/bin/env bash
# L3 Code Verifier：memory 1.0.0 的确定性验收（具名记忆本存放在持有机插件状态目录，按工作区声明注入，私有流跨机读写，旧库一次性认领）。
#
#   bash .dickda/verifiers/memory-code.sh
#
# dickda verify --track code 给 .dickda/verifiers/ 下每个脚本 180 秒；全仓 `npm test` 的基线就要 150–180 秒，
# 放不进同一个脚本。所以全仓 npm test 写在 .dickda/project.json 的 verifyCommands 里（每条 300 秒），这里跑其余全部；
# 手工验收时两处都要跑，顺序见 .dickda/project.md。
set -e
cd "${DICKDA_ROOT:-$(cd "$(dirname "$0")/../.." && pwd)}"
report="$(mktemp)"
trap 'rm -f "$report"' EXIT

echo '== 依赖'
npm ci --no-audit --no-fund
node scripts/install-plugins.mjs

echo '== L2：架构规则与规则自检'
node .dickda/lints/memory-architecture.mjs
node .dickda/lints/memory-architecture.mjs --self-test

echo '== L3：memory 的全部测试（九个测试文件都在，不许留占位 todo 或 skip）'
for name in optmem queue store service declarations claim main instructions architecture; do
  test -f "test/plugins/memory/$name.test.mjs" || { echo "缺少 test/plugins/memory/$name.test.mjs"; exit 1; }
done
node --import ./test/coda-view-loader.mjs --test --test-reporter=tap 'test/plugins/memory/*.test.mjs' > "$report" 2>&1 || { tail -n 120 "$report"; exit 1; }
grep -E '^# (tests|pass|fail|skipped|todo) ' "$report"
if ! grep -qx '# todo 0' "$report" || ! grep -qx '# skipped 0' "$report"; then
  echo 'memory 的测试里还有占位（todo）或跳过（skip）：'
  grep -E '# (TODO|SKIP)' "$report" | head -n 60
  exit 1
fi

echo '== L3：cover 与上游黄金表逐块相等'
node .dickda/verifiers/memory-cover-golden.mjs

echo '== 既有静态门禁'
node scripts/check-plugins.mjs
node scripts/check-versions.mjs origin/main
coda plugin check plugins/memory
node scripts/check-plugin-runtime.mjs plugins/memory --module

echo '== 并发用例连续 25 次'
for i in $(seq 25); do
  node --test test/plugins/memory/service.test.mjs > "$report" 2>&1 || { tail -n 120 "$report"; echo "service.test.mjs 第 $i 次失败"; exit 1; }
done
echo 'service.test.mjs 连续 25 次通过'

echo 'memory-code：全部通过（全仓 npm test 另见 verifyCommands）'
