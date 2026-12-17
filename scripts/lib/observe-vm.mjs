// observe 托管的 VictoriaMetrics 三个平台子包（plugins/observe-vm-<平台>）共用：上游锁定表与包内容约定。
// 它们是纯 npm 包，不是 Coda 插件：没有 contributes，二进制不进仓，发布前由 scripts/stage-observe-vm.mjs 放入。
import { readFileSync } from 'node:fs';

export const LOCK = JSON.parse(readFileSync(new URL('../observe-vm-lock.json', import.meta.url), 'utf8'));
export const BINARY = 'bin/victoria-metrics';
export const packageId = platform => `observe-vm-${platform}`;
export const packageName = platform => `@coda-console/${packageId(platform)}`;
// 平台名就是 npm 的 `<os>-<cpu>`。
export const osCpu = platform => platform.split('-');

// 清单名属于哪个平台子包；不是则 undefined。
export const platformOf = (name, lock = LOCK) => Object.keys(lock.platforms).find(platform => packageName(platform) === name);

// 包里只能有这些文件：package.json 与 README.md、LICENSE 之外只有那个二进制。
export const expectedFiles = () => ['LICENSE', 'README.md', BINARY, 'package.json'];
