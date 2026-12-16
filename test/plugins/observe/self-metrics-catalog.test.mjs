// observe 自己的指标目录的版本守卫：每个版本的摘要记在这里，目录内容一改而版本号没升，测试就红。
// 改目录的做法：升 CATALOG.version、换新的 from（晚于旧版本已经上报过的窗口），在 DIGESTS 里加一行新版本的摘要，并把旧版本的完整目录留作升级用例的素材。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseCatalog } from '../../../plugins/observe/lib/inbox.mjs';
import { CATALOG } from '../../../plugins/observe/lib/self-metrics.mjs';

// 版本 → parseCatalog 给出的摘要（规范化后的指标，不含版本号与 from）。
const DIGESTS = {
  1: '5e306c0941de95a7db632a08d45042e9170d6b5db5579945de96785bf5ae785f',
  2: '98262dc929a77ba5a113eab59d2538dbb0a846021ec9ad979cc2e77f37a7c2a5',
};
const V1 = JSON.parse(readFileSync(new URL('self-metrics-catalog-v1.json', import.meta.url), 'utf8'));

test('every version of the self-metrics catalog has a digest snapshot, and the current catalog is exactly the snapshot of its own version', () => {
  assert.equal(parseCatalog(V1).hash, DIGESTS[1], '版本 1 的完整目录必须与快照一致');
  assert.deepEqual(Object.keys(DIGESTS).map(Number), Array.from({ length: CATALOG.version }, (_, i) => i + 1), '每个版本都要有快照，也不能多');
  assert.equal(parseCatalog(CATALOG).hash, DIGESTS[CATALOG.version], '目录内容变了：升 version、换新的 from，并在 DIGESTS 里记新版本的摘要');
});

test('a new version starts after the old one, and the old version stays as it was bound', () => {
  assert.ok(CATALOG.version > V1.version && CATALOG.from > V1.from);
  assert.notEqual(DIGESTS[2], DIGESTS[1]);
});
