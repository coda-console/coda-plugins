// 消费方根签的通用资源消耗记录 `coda/resource-usage`：解析与校验、(作者, kind, id) 去重（version 大者，同 version 取 sig 字典序大者）、
// 并进消耗榜（签名人不是好友也上榜且不改好友数、槽位进时间窗与趋势、按应用汇总并换插件显示名），以及 JEV 日期后缀查价。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { summarize } from '../../../plugins/token-board/lib/merge.mjs';
import { priceTable, resolvePrice } from '../../../plugins/token-board/lib/price-core.mjs';
import { liveReceipts, outranksReceipt, readResourceUsageRecord, RESOURCE_USAGE_KIND } from '../../../plugins/token-board/lib/usage.mjs';

process.env.TZ = 'UTC';
const RU = 'coda/resource-usage';
const A = `ed25519:${'a'.repeat(64)}`, B = `ed25519:${'b'.repeat(64)}`, GUEST = `ed25519:${'c'.repeat(64)}`;
const DAY = '2026-03-18', MIDNIGHT = Date.parse(`${DAY}T00:00:00Z`), SLOT = Date.parse(`${DAY}T08:00:00Z`), NOW = Date.parse(`${DAY}T10:07:30Z`);
const WINDOW = { from: MIDNIGHT, to: NOW + 1 };
const PRICES = { 'gpt-5': [1.25, 10, 0.125, 0] };
const item = (over = {}) => ({ app: 'eggclaw-label', model: { a: 'gpt-5', i: 'openai-responses' }, slots: [[SLOT, 1000, 500, 0, 0]], ...over });
const receipt = (author, over = {}) => ({ author, kind: RU, id: 'prov/2026-03-18', version: 1, audience: ['public'], sig: 'aa', body: { v: 1, provider: 'prov', day: DAY, unit: 'token', items: [item()] }, ...over });
// 目录条目：提供机本地回执（record: resource-usage）或好友镜像（record: mirror）。
const local = ({ audience, ...rec }) => ({ owner: 'me', location: 'Mac', local: true, id: `r/${rec.author}/${rec.id}/${rec.version}`, version: '1', spec: { record: 'resource-usage', ...rec } });
const mirror = ({ audience, cert, ...rec }) => ({ owner: 'me', location: 'Mac', local: true, id: `m/${rec.author}/${rec.id}/${rec.version}`, version: '1', spec: { record: 'mirror', ...rec } });
const state = (author, friends = []) => ({ owner: 'me', location: 'Mac', local: true, id: 'state', version: '1', spec: { record: 'state', share: true, syncState: 'synced', lastSyncAt: null, error: null, withdrawal: null, author, friends } });
const plugins = names => ({ owner: 'me', location: 'Mac', local: true, id: 'plugins', version: '1', spec: { record: 'plugins', names } });
const person = (summary, author) => summary.board.entries.find(entry => entry.author === author);

test('解析：合法记录读成按应用的行；cert、v、unit、day、槽位与模型身份不合格的拒绝或丢掉', () => {
  const read = readResourceUsageRecord(receipt(GUEST));
  assert.equal(read.sourceId, 'prov');
  assert.deepEqual(read.items.map(one => [one.app, one.rows.length, one.rows[0].start, one.rows[0].input, one.rows[0].output, one.rows[0].asked, one.rows[0].api]), [['eggclaw-label', 1, SLOT, 1000, 500, 'gpt-5', 'openai-responses']]);
  const body = over => ({ ...receipt(GUEST).body, ...over });
  assert.equal(readResourceUsageRecord({ ...receipt(GUEST), cert: {} }), null, '禁 cert');
  assert.equal(readResourceUsageRecord(receipt(GUEST, { body: body({ v: 2 }) })), null);
  assert.equal(readResourceUsageRecord(receipt(GUEST, { body: body({ unit: 'request' }) })), null);
  assert.equal(readResourceUsageRecord(receipt(GUEST, { body: body({ day: '2026-03-19' }) })), null, 'day 与 id 不符');
  assert.equal(readResourceUsageRecord(receipt(GUEST, { id: 'prov/2026-02-30', body: body({ day: '2026-02-30' }) })), null);
  const bad = [
    item({ slots: [[SLOT + 1, 1, 1, 0, 0]] }),               // 槽起点没对齐 30 分钟
    item({ slots: [[MIDNIGHT + 86_400_000, 1, 1, 0, 0]] }),  // 不在这一天里
    item({ slots: [[SLOT, 1, -1, 0, 0]] }),                  // 负数
    item({ slots: [[SLOT, 1, 1.5, 0, 0]] }),                 // 不是整数
    item({ slots: [[SLOT, 1, 1, 0]] }),                      // 少一项
    item({ model: {} }),                                     // 没有型号身份
    item({ model: { i: 'Bad Api' } }),
    item({ app: 3 }),
    item({ slots: [[SLOT, 1, 1, 0, 0], [SLOT + 1, 1, 1, 0, 0]] }),   // 一个坏槽整行丢掉
  ];
  const mixed = readResourceUsageRecord(receipt(GUEST, { body: body({ items: [...bad, item({ app: '', slots: [[SLOT, 7, 0, 0, 0]] })] }) }));
  assert.deepEqual(mixed.items.map(one => [one.app, one.rows[0].input]), [['', 7]], '只有合格的一行留下，空串 app 是普通会话');
});

test('去重：同 (author, kind, id) 取 version 大的；同 version 按 AIP-01 取 sig 十六进制字典序大的；不同 id 各算各的', () => {
  const rows = records => liveReceipts(records).map(({ author, read }) => [author, read.items[0].rows[0].input]);
  const withInput = (input, over) => receipt(GUEST, { ...over, body: { ...receipt(GUEST).body, items: [item({ slots: [[SLOT, input, 0, 0, 0]] })] } });
  assert.deepEqual(rows([withInput(1, { version: 1 }), withInput(2, { version: 3 }), withInput(3, { version: 2 })]), [[GUEST, 2]]);
  assert.deepEqual(rows([withInput(1, { sig: '0f' }), withInput(2, { sig: 'a0' }), withInput(3, { sig: '9z'.replace('z', 'f') })]), [[GUEST, 2]], '同 version：a0 > 9f > 0f');
  assert.deepEqual(rows([withInput(2, { sig: 'a0' }), withInput(1, { sig: '0f' })]), [[GUEST, 2]], '与顺序无关');
  assert.deepEqual(rows([withInput(1), receipt(GUEST, { id: 'prov/2026-03-17', body: { ...receipt(GUEST).body, day: '2026-03-17', items: [item({ slots: [[SLOT - 86_400_000, 2, 0, 0, 0]] })] } })]).map(row => row[1]).sort(), [1, 2]);
  assert.deepEqual(liveReceipts([{ ...receipt(GUEST), kind: 'coda/token-day' }]), []);
  assert.equal(RESOURCE_USAGE_KIND, RU);
});

test('去重比较函数全程共用：同 version 的 sig 大者胜，不看先后', () => {
  assert.equal(outranksReceipt({ version: 2, sig: '00' }, { version: 1, sig: 'ff' }), true);
  assert.equal(outranksReceipt({ version: 1, sig: 'ff' }, { version: 1, sig: '0a' }), true);
  assert.equal(outranksReceipt({ version: 1, sig: '0a' }, { version: 1, sig: 'ff' }), false);
  assert.equal(outranksReceipt({ version: 1, sig: 'aa' }, { version: 1, sig: 'aa' }), false);
});

test('合入消耗榜：非好友的签名人直接上榜并折算金额，好友数与未分享数不变；提供机本地与好友镜像的同一条只计一次', () => {
  const entries = [state(A, [B]), local(receipt(GUEST)), mirror(receipt(GUEST)), mirror(receipt(B, { version: 2, sig: 'b1' })), local(receipt(B, { version: 1, sig: 'ff' }))];
  const summary = summarize(entries, { ...WINDOW, prices: PRICES, range: 'today' });
  const guest = person(summary, GUEST);
  assert.equal(guest.totalTokens, 1500, '同一条本地与镜像各一份，只计一次');
  assert.equal(guest.shared, true);
  assert.ok(Math.abs(guest.cost - 0.00625) < 1e-9, `折算金额 ${guest.cost}`);
  assert.equal(guest.unpricedTokens, 0);
  assert.equal(person(summary, B).totalTokens, 1500, '好友 B：version 2 的镜像胜出，version 1 的本地不再加');
  assert.deepEqual([summary.board.friends, summary.board.unshared], [1, 0], '好友数、未分享数只算真实好友');
  assert.deepEqual(summary.board.entries.map(entry => entry.author).sort(), [A, B, GUEST].sort(), '自己没有用量也在榜上');
  const line = summary.trend.lines.find(one => one.author === GUEST);
  assert.equal(line.cumulative.at(-1), 1500, '今日累计曲线并入槽位');
  assert.equal(line.cumulative[Math.floor((SLOT - MIDNIGHT) / 1_800_000) - 1], 0);
  assert.equal(line.cumulative[Math.floor((SLOT - MIDNIGHT) / 1_800_000)], 1500, '落在槽起点所在的桶');
  assert.equal(summary.mine.totalTokens, 0, '「我」只算自己设备的本机用量');
});

test('窗口：槽位按槽起点落在 [from, to) 才算；同作者自己设备的日归档叠加、不双计', () => {
  const before = summarize([local(receipt(GUEST))], { from: SLOT + 1_800_000, to: NOW + 1, prices: PRICES });
  assert.equal(person(before, GUEST)?.totalTokens ?? 0, 0);
  const day = { owner: 'me', location: 'Mac', local: true, id: 'u', version: '1', spec: { record: 'usage', kind: 'coda/token-day', id: `dev/2026-03`, author: GUEST, sourceId: 'dev', legacy: [],
    body: { v: 3, normalized: true, days: { [DAY]: { codex: [{ a: 'gpt-5', i: 'openai-responses', n: [100, 0, 0, 0, 1, 1] }] } } } } };
  const both = summarize([state(A), day, local(receipt(GUEST))], { ...WINDOW, prices: PRICES });
  assert.equal(person(both, GUEST).totalTokens, 1500 + 100, '自己设备 100 + 回执 1500，各算各的');
});

test('按应用汇总：app 映射成插件显示名，没有插件记录时回退原 app；空串 app 保留为普通会话；回执与个人用量的型号合在人物总量里', () => {
  const two = receipt(GUEST, { body: { ...receipt(GUEST).body, items: [item(), item({ app: '', model: { a: 'gpt-5' }, slots: [[SLOT, 100, 0, 0, 0]] }), item({ app: 'eggclaw-label', model: { a: 'claude-opus', i: 'anthropic-messages' }, slots: [[SLOT, 10, 0, 0, 0]] })] } });
  const named = summarize([local(two), plugins({ 'eggclaw-label': '小蛋标注' })], { ...WINDOW, prices: PRICES });
  const guest = person(named, GUEST);
  assert.equal(guest.totalTokens, 1610);
  assert.deepEqual(guest.apps.map(app => [app.app, app.name, app.totalTokens]), [['eggclaw-label', '小蛋标注', 1510], ['', '', 100]]);
  assert.deepEqual(guest.apps[0].models.map(model => [model.model, model.totalTokens]), [['gpt-5', 1500], ['claude-opus', 10]]);
  assert.ok(guest.apps[0].cost > 0 && guest.apps[0].unpricedTokens === 10, '应用的金额与未计价按型号折算');
  const bare = summarize([local(two)], { ...WINDOW, prices: PRICES });
  assert.equal(person(bare, GUEST).apps[0].name, 'eggclaw-label', '没有插件记录：显示原 app');
  const plain = summarize([state(A), local(receipt(GUEST, { body: { ...receipt(GUEST).body, items: [] } }))], WINDOW);
  assert.equal(person(plain, GUEST).apps, undefined);
});

test('JEV 日期后缀查价：typesafe/jev-1.14-20261014 命中 jev-1.14.0 的输入价 $0.042/1M、输出 $0；别的查价规则不变', () => {
  const table = priceTable({ 'typesafe/jev-1.14.0': { litellm_provider: 'typesafe', input_cost_per_token: 4.2e-8, output_cost_per_token: 0 } });
  assert.deepEqual(resolvePrice('typesafe/jev-1.14-20261014', table), [0.042, 0, 0, 0]);
  assert.deepEqual(resolvePrice('jev-1.14-20261014', table), [0.042, 0, 0, 0]);
  assert.deepEqual(resolvePrice('typesafe/jev-1.14.0', table), [0.042, 0, 0, 0]);
  assert.equal(resolvePrice('typesafe/jev-1.15-20261014', table), null, '版本不同不借用');
  assert.equal(resolvePrice('typesafe/jev-1.14', table), null, '没有日期后缀不加 .0');
  const exact = { 'typesafe/jev-1.14': [1, 1, 0, 0], 'typesafe/jev-1.14.0': [2, 2, 0, 0] };
  assert.deepEqual(resolvePrice('typesafe/jev-1.14-20261014', exact), [1, 1, 0, 0], '同前缀键先于 .0 补丁键');
});
