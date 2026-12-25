// CI 分片用：把一个测试文件的顶层用例分给几个分片。CODA_TEST_SLICES 是 {测试文件: "i/n"}（scripts/ci-tests.mjs 给出），
// 名单里的文件 import 的 node:test 换成下面这份：第 k 次调用 test 只在 k % n === i - 1 的分片里登记，其余分片不登记。
// 每个用例按出现次序恰好归一个分片，不看标题；it 与 test 同样计数，describe、suite 分不开，直接报错。文件自己和不在名单里的文件都不用改。
import { registerHooks } from 'node:module';
import { relative } from 'node:path';
import { pathToFileURL } from 'node:url';

const entry = process.argv[1];
const slice = entry && JSON.parse(process.env.CODA_TEST_SLICES || '{}')[relative(process.cwd(), entry)];
if (slice) {
  const [, i, n] = /^([1-9]\d*)\/([1-9]\d*)$/.exec(slice) ?? [];
  if (!n || Number(i) > Number(n)) throw new Error(`CODA_TEST_SLICES 里 ${entry} 的分片写法不对：${slice}`);
  const source = `import real from 'node:test';
export * from 'node:test';
let count = 0;
const mine = register => (...args) => count++ % ${n} === ${i - 1} ? register(...args) : undefined;
export const test = Object.assign(mine(real), { skip: mine(real.skip), todo: mine(real.todo) });
export { test as it };
export const describe = () => { throw new Error('切开的测试文件只能在顶层用 test 或 it 登记用例，不能用 describe、suite'); };
export { describe as suite };
export default test;`;
  const url = `data:text/javascript,${encodeURIComponent(source)}`, parent = pathToFileURL(entry).href;
  registerHooks({
    resolve: (specifier, context, nextResolve) => specifier === 'node:test' && context.parentURL === parent
      ? { url, shortCircuit: true } : nextResolve(specifier, context),
  });
}
