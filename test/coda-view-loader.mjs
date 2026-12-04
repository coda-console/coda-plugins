// 测试里的 WebView 标准库映射：Coda 客户端在页面里提供同源的 coda-view://lib/v1/*.js，Node 解不了这种地址，
// 这里把它们指到仓库内的同等实现：accord.js 是协议包的同一份（@coda-console/protocol/accord），accord-name.js 是 test/helpers 里按契约写的。
// 测试要模拟旧版客户端没有某个模块（404）：先把它的地址放进 globalThis.codaViewMissing（数组），该模块的 import 就会失败。
// 用法：node --import ./test/coda-view-loader.mjs --test …
import { registerHooks } from 'node:module';

const LIBRARIES = new Map([
  ['coda-view://lib/v1/accord.js', import.meta.resolve('@coda-console/protocol/accord')],
  ['coda-view://lib/v1/accord-name.js', import.meta.resolve('./helpers/coda-view-accord-name.mjs')],
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    const url = LIBRARIES.get(specifier);
    if (!url) return nextResolve(specifier, context);
    if (globalThis.codaViewMissing?.includes(specifier)) throw Object.assign(new Error(`404: ${specifier}`), { code: 'ERR_MODULE_NOT_FOUND' });
    return { url, shortCircuit: true };
  },
});
