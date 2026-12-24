// 测试里的 WebView 标准库映射：Coda 客户端在页面里提供同源的 coda-view://lib/v1/*.js，Node 解不了这种地址，
// 这里把它们指到仓库内的同等实现：accord.js 是协议包的同一份（@coda-console/protocol/accord），accord-name.js 是 test/helpers 里按契约写的，
// 页面库与 React 是 scripts/view-kit/v1 里的原样副本。页面地址带 ?page=<n>（test/helpers/view-page.mjs）时页面库也各给一份，React 仍共用。
// 测试要模拟旧版客户端没有某个模块（404）：先把它的地址放进 globalThis.codaViewMissing（数组），该模块的 import 就会失败。
// 用法：node --import ./test/coda-view-loader.mjs --test …
import { registerHooks } from 'node:module';

const kit = name => new URL(`../scripts/view-kit/v1/${name}`, import.meta.url).href;
const VIEW = 'coda-view://lib/v1/view.js';
const LIBRARIES = new Map([
  ['coda-view://lib/v1/accord.js', import.meta.resolve('@coda-console/protocol/accord')],
  ['coda-view://lib/v1/accord-name.js', import.meta.resolve('./helpers/coda-view-accord-name.mjs')],
  [VIEW, kit('view.js')],
  ['coda-view://lib/v1/react.js', kit('react.js')],
  ['coda-view://lib/v1/react-jsx-runtime.js', kit('react-jsx-runtime.js')],
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    const url = LIBRARIES.get(specifier);
    if (!url) return nextResolve(specifier, context);
    if (globalThis.codaViewMissing?.includes(specifier)) throw Object.assign(new Error(`404: ${specifier}`), { code: 'ERR_MODULE_NOT_FOUND' });
    return { url: specifier === VIEW ? url + new URL(context.parentURL).search : url, shortCircuit: true };
  },
});
