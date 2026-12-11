// 消费方根签的通用资源消耗记录 `coda/resource-usage`：解析与校验、(作者, kind, id) 去重（version 大者，同 version 取 sig 字典序大者）、
// 并进消耗榜（签名人不是好友也上榜且不改好友数、槽位进时间窗与趋势、按应用汇总并换插件显示名；回执只管上榜、不算分享设备用量），以及 JEV 日期后缀查价。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { summarize } from '../../../plugins/token-board/lib/merge.mjs';
import { priceTable, resolvePrice } from '../../../plugins/token-board/lib/price-core.mjs';
import { buildTodayBody, liveReceipts, outranksReceipt, readArchiveRecord, readResourceUsageRecord, RESOURCE_USAGE_KIND } from '../../../plugins/token-board/lib/usage.mjs';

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
    item({ model: { i: '' } }),                              // i 不满足协议：空、非字符串、超 200 字、含 NUL
    item({ model: { i: 7 } }),
    item({ model: { i: 'x'.repeat(201) } }),
    item({ model: { i: 'a\0b' } }),
    item({ app: 3 }),
    item({ slots: [[SLOT, 1, 1, 0, 0], [SLOT + 1, 1, 1, 0, 0]] }),   // 一个坏槽整行丢掉
  ];
  const mixed = readResourceUsageRecord(receipt(GUEST, { body: body({ items: [...bad, item({ app: '', slots: [[SLOT, 7, 0, 0, 0]] })] }) }));
  assert.deepEqual(mixed.items.map(one => [one.app, one.rows[0].input]), [['', 7]], '只有合格的一行留下，空串 app 是普通会话');
});

test('解析：provider 放宽到 128 字（不含 / 与 NUL），id 必须是 <provider>/<day> 且 UTF-8 至多 256 字节，day 须是合法的 UTC 日历日期', () => {
  const at = (provider, over = {}) => receipt(GUEST, { id: `${provider}/${DAY}`, body: { ...receipt(GUEST).body, provider }, ...over });
  for (const length of [100, 101, 128]) {
    const read = readResourceUsageRecord(at('p'.repeat(length)));
    assert.equal(read?.sourceId, 'p'.repeat(length), `${length} 字的 provider 通过`);
    assert.equal(read.items.length, 1);
  }
  assert.equal(readResourceUsageRecord(at('p'.repeat(129))), null, '129 字不行');
  assert.equal(readResourceUsageRecord(at('提'.repeat(81)))?.provider, '提'.repeat(81), '81 个汉字：id 254 字节，通过');
  assert.equal(readResourceUsageRecord(at('提'.repeat(82))), null, '82 个汉字：id 257 字节，超过 256 字节');
  assert.equal(readResourceUsageRecord(at('my provider'))?.sourceId, 'my provider', '空白不是禁用字符');
  assert.equal(readResourceUsageRecord(at('a/b')), null, 'provider 不含 /');
  assert.equal(readResourceUsageRecord(at('a\0b')), null, 'provider 不含 NUL');
  assert.equal(readResourceUsageRecord(at('')), null, 'provider 不为空');
  assert.equal(readResourceUsageRecord(receipt(GUEST, { id: 'other/2026-03-18' })), null, 'provider 与 id 不符');
  assert.equal(readResourceUsageRecord(receipt(GUEST, { id: 'prov/2026-03-17' })), null, 'day 与 id 不符');
  assert.equal(readResourceUsageRecord(receipt(GUEST, { id: 'prov/2026-03-18/x' })), null);
  assert.equal(readResourceUsageRecord(receipt(GUEST, { body: { ...receipt(GUEST).body, provider: 7 } })), null, 'provider 不是字符串');
  assert.equal(readResourceUsageRecord(receipt(GUEST, { id: 'prov/2026-13-01', body: { ...receipt(GUEST).body, day: '2026-13-01' } })), null, '不是日历日期');
  assert.equal(readResourceUsageRecord(receipt(GUEST, { id: 'prov/2026-3-18', body: { ...receipt(GUEST).body, day: '2026-3-18' } })), null, 'day 不是 YYYY-MM-DD');
});

test('WebView 里没有 Node 的 Buffer：回执的 id 字节数用 TextEncoder 算，解析与合入榜单照常，超过 256 字节的仍然拒绝', () => {
  const buffer = Object.getOwnPropertyDescriptor(globalThis, 'Buffer');
  const at = provider => receipt(GUEST, { id: `${provider}/${DAY}`, body: { ...receipt(GUEST).body, provider } });
  delete globalThis.Buffer;
  try {
    assert.equal(typeof globalThis.Buffer, 'undefined');
    assert.equal(readResourceUsageRecord(receipt(GUEST)).items.length, 1);
    assert.equal(readResourceUsageRecord(at('提'.repeat(81)))?.provider, '提'.repeat(81), '81 个汉字：id 254 字节');
    assert.equal(readResourceUsageRecord(at('提'.repeat(82))), null, '82 个汉字：id 257 字节');
    assert.equal(person(summarize([state(A, [B]), local(receipt(GUEST))], { ...WINDOW, prices: PRICES, range: 'today' }), GUEST).totalTokens, 1500);
  } finally { Object.defineProperty(globalThis, 'Buffer', buffer); }
  assert.equal(typeof globalThis.Buffer, 'function');
});

test('解析：model 是 i、a、s、u、m 的任意非空子集，只带 u 的也计入总量与明细；slots 为空、同一槽起点出现两次的整项丢掉', () => {
  const only = model => readResourceUsageRecord(receipt(GUEST, { body: { ...receipt(GUEST).body, items: [item({ model, slots: [[SLOT, 1000, 500, 0, 0]] })] } }));
  for (const model of [{ u: 'gpt-5' }, { i: 'openai-responses' }, { a: 'gpt-5' }, { s: 'gpt-5-2026' }, { m: 'gpt-5' }, { m: 'gpt-5', a: 'x' }, { i: 'openai-responses', u: 'gpt-5' }, { i: 'CustomAPI', a: 'x' }, { i: 'CustomAPI' }, { i: 'Bad Api', a: 'x' }, { i: 'a', a: 'b', s: 'c', u: 'd', m: 'e' }]) {
    assert.equal(only(model)?.items.length, 1, JSON.stringify(model));
  }
  for (const model of [{}, { u: '' }, { u: 7 }, { u: 'x'.repeat(201) }, { i: 'x'.repeat(201) }, { i: 7 }, { i: 'a\0b' }, { x: 'gpt-5' }]) assert.equal(only(model)?.items.length ?? 0, 0, JSON.stringify(model));
  const row = only({ u: 'gpt-5' }).items[0].rows[0];
  assert.deepEqual([row.same, row.asked, row.served, row.api, row.model], ['gpt-5', null, null, null, null]);
  // 只有 u 的模型行经榜单：合进总量与按应用的明细，按 u 的名字计价。
  const body = { ...receipt(GUEST).body, items: [item({ model: { u: 'gpt-5' }, slots: [[SLOT, 1000, 500, 0, 0]] })] };
  const guest = person(summarize([local(receipt(GUEST, { body }))], { ...WINDOW, prices: PRICES }), GUEST);
  assert.equal(guest.totalTokens, 1500);
  assert.deepEqual(guest.models.map(model => [model.model, model.totalTokens]), [['gpt-5', 1500]]);
  assert.deepEqual(guest.apps.map(app => [app.app, app.totalTokens, app.models.map(model => model.model)]), [['eggclaw-label', 1500, ['gpt-5']]]);
  assert.ok(Math.abs(guest.cost - 0.00625) < 1e-9, `折算金额 ${guest.cost}`);
  // slots 为空、同一槽起点出现两次：整项丢掉，别的项照旧。
  const mixed = readResourceUsageRecord(receipt(GUEST, { body: { ...receipt(GUEST).body, items: [item({ slots: [] }), item({ slots: [[SLOT, 1, 0, 0, 0], [SLOT, 2, 0, 0, 0]] }), item({ slots: [[SLOT, 1, 0, 0, 0], [SLOT + 1_800_000, 2, 0, 0, 0]] })] } }));
  assert.deepEqual(mixed.items.map(one => one.rows.map(row => row.input)), [[1, 2]]);
  // 每一项都被丢掉（空 slots、重复槽起点）：整条回执不要，签名人不上榜，不靠它得到 receiptAuthors 的资格。
  const invalid = { slots: [], dup: [[SLOT, 1, 0, 0, 0], [SLOT, 2, 0, 0, 0]] };
  for (const [name, items] of [['空 slots', [item({ slots: invalid.slots })]], ['重复槽起点', [item({ slots: invalid.dup })]], ['全部项都不合格', [item({ slots: invalid.slots }), item({ slots: invalid.dup }), item({ model: {} })]], ['没有项', []]]) {
    const bad = receipt(GUEST, { body: { ...receipt(GUEST).body, items } });
    assert.equal(readResourceUsageRecord(bad), null, name);
    assert.deepEqual(liveReceipts([bad]), [], name);
    const summary = summarize([state(A, [B]), local(bad), local(receipt(B, { body: { ...receipt(B).body, items } }))], { ...WINDOW, prices: PRICES, range: 'today' });
    assert.equal(summary.board.entries.some(entry => entry.author === GUEST), false, `${name}：访客不在榜上`);
    assert.equal(summary.board.entries.some(entry => entry.author === B), false, `${name}：好友也不凭它上榜`);
    assert.deepEqual([summary.board.friends, summary.board.unshared], [1, 1], `${name}：好友照旧计在没分享里`);
    assert.deepEqual(summary.board.entries.map(entry => entry.author), [A], `${name}：榜上只有自己`);
  }
});

test('回执只让人上榜、不算分享设备用量：真实好友关了分享、只签了访客回执，照常上消耗榜，但仍计在 unshared 里，借用榜里也不当作「已分享消耗」', () => {
  const lendingMirror = { owner: 'me', location: 'Mac', local: true, id: 'l', version: '1', spec: { record: 'mirror', author: GUEST, kind: 'coda/token-lending', id: 'dev/2026-03', version: 1, body: { v: 1, models: ['gpt-5'], rows: [], incomplete: false } } };
  const base = summarize([state(A, [B, GUEST]), local(receipt(B))], { ...WINDOW, prices: PRICES });
  const friend = person(base, B);
  assert.equal(friend.totalTokens, 1500, 'B 凭已签回执上榜');
  assert.deepEqual([friend.shared, friend.hasReceipts], [false, true]);
  assert.deepEqual([base.board.friends, base.board.unshared], [2, 2], 'B、GUEST 都没分享设备用量：unshared 照旧是 2，没有因为 B 有回执少算一个');
  assert.deepEqual([base.charity.legacy, base.charity.unshared, base.begging.legacy, base.begging.unshared], [0, 2, 0, 2], '借用榜：B 不是「只分享了消耗」的旧版，和没分享的一样计在 unshared');
  // 对照：真有设备用量记录的好友才是 shared，在借用榜里是旧版（只分享了消耗、没有借用汇总）。
  const day = { owner: 'me', location: 'Mac', local: true, id: 'd', version: '1', spec: { record: 'mirror', author: B, kind: 'coda/token-today', id: 'phone', version: 1,
    body: buildTodayBody([{ start: SLOT, agent: 'claude', model: 'opus', input: 10, output: 0, cacheRead: 0, cacheWrite: 0, turns: 1, reportedTurns: 1 }], { now: NOW }) } };
  const sharing = summarize([state(A, [B, GUEST]), day, local(receipt(B))], { ...WINDOW, prices: PRICES });
  assert.deepEqual([person(sharing, B).shared, sharing.board.unshared, sharing.charity.legacy, sharing.charity.unshared], [true, 1, 1, 1]);
  // 访客（非好友）：有回执就上榜，不动好友数、unshared 与借用榜的计数。
  const guestOnly = summarize([state(A, [B]), local(receipt(GUEST)), lendingMirror], { ...WINDOW, prices: PRICES });
  assert.deepEqual([person(guestOnly, GUEST).shared, person(guestOnly, GUEST).hasReceipts, guestOnly.board.friends, guestOnly.board.unshared], [false, true, 1, 1]);
});

// 没有好友网关的宿主：状态里没有作者；机主自己的本机用量（匿名桶，记录没有作者）在「我」里，访客回执让访客上榜。
const hostUsage = (start, input) => ({ owner: 'me', location: 'Mac', local: true, id: `host/${start}`, version: '1', spec: { record: 'usage', kind: 'coda/token-today', id: 'dev', author: null, sourceId: 'dev', legacy: [],
  body: buildTodayBody([{ start, agent: 'claude', model: 'opus', input, output: 0, cacheRead: 0, cacheWrite: 0, turns: 1, reportedTurns: 1 }], { now: NOW }) } });
const linesOf = summary => summary.trend.lines.map(line => [line.author, line.self, line.cumulative.at(-1)]);

test('趋势线：没有好友网关的宿主收到访客回执，机主本机合计的线仍在并叠上访客的线；访客回执在昨天、机主今天有消耗时今日线也在；机主没有用量时不多画一条零线', () => {
  const today = { ...WINDOW, prices: PRICES, range: 'today' };
  const both = summarize([state(null, []), hostUsage(SLOT, 700), local(receipt(GUEST))], today);
  assert.deepEqual(both.board.entries.map(entry => entry.author), [GUEST], '榜上没有本人的行');
  assert.deepEqual(linesOf(both), [[null, true, 700], [GUEST, false, 1500]], '机主的线排在最前，再叠访客的');
  assert.equal(both.mine.totalTokens, 700);
  const yesterday = receipt(GUEST, { id: 'prov/2026-03-17', body: { ...receipt(GUEST).body, day: '2026-03-17', items: [item({ slots: [[SLOT - 86_400_000, 1000, 500, 0, 0]] })] } });
  const past = summarize([state(null, []), hostUsage(SLOT, 700), local(yesterday)], today);
  assert.deepEqual(linesOf(past), [[null, true, 700], [GUEST, false, 0]], '访客今天没有用量，机主今天的线照样在');
  const idle = summarize([state(null, []), local(receipt(GUEST))], today);
  assert.deepEqual(linesOf(idle), [[GUEST, false, 1500]], '机主今天没有用量：不多画一条零线');
  const alone = summarize([state(null, []), hostUsage(SLOT, 700)], today);
  assert.deepEqual(linesOf(alone), [[null, true, 700]], '没有访客：照旧是「我」一条');
  const withGateway = summarize([state(A, []), hostUsage(SLOT, 700), local(receipt(GUEST))], today);
  assert.deepEqual(withGateway.trend.lines.map(line => [line.author, line.self]), withGateway.board.entries.map(entry => [entry.author, entry.self]), '有本人的行时线只按榜单各行，不再多出一条本机线');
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
  assert.deepEqual([guest.shared, guest.hasReceipts], [false, true], '回执让它上榜，但它没有分享设备用量');
  assert.ok(Math.abs(guest.cost - 0.00625) < 1e-9, `折算金额 ${guest.cost}`);
  assert.equal(guest.unpricedTokens, 0);
  assert.equal(person(summary, B).totalTokens, 1500, '好友 B：version 2 的镜像胜出，version 1 的本地不再加');
  assert.deepEqual([summary.board.friends, summary.board.unshared], [1, 1], '好友数只算真实好友；好友 B 只有回执、没分享设备用量：回执让它上榜，仍计在没分享里');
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
  assert.equal(person(plain, GUEST), undefined, '没有任何合格的项：不上榜');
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

test('线上 JEV 回执项（i 是模型路由来源地址、不合 API_KIND）通过解析，进总量、型号明细、按应用明细，并按 jev-1.14.0 折算；设备归档的 i 仍须是 API_KIND', () => {
  const model = { i: 'model-router/source@1/bec3d897-271d-4c59-a613-cbdf196cccc3', a: 'typesafe/jev-1.14', s: 'typesafe/jev-1.14-20261014' };
  const body = { ...receipt(GUEST).body, items: [item({ model, slots: [[SLOT, 49330, 1200, 0, 0]] })] };
  const read = readResourceUsageRecord(receipt(GUEST, { body }));
  assert.deepEqual(read.items[0].rows.map(row => [row.api, row.asked, row.served, row.input, row.output]), [[model.i, model.a, model.s, 49330, 1200]]);
  const table = priceTable({ 'typesafe/jev-1.14.0': { litellm_provider: 'typesafe', input_cost_per_token: 4.2e-8, output_cost_per_token: 0 } });
  const prices = { [model.s]: resolvePrice(model.s, table) };
  const guest = person(summarize([local(receipt(GUEST, { body }))], { ...WINDOW, prices }), GUEST);
  assert.equal(guest.totalTokens, 50530);
  assert.deepEqual(guest.models.map(one => [one.model, one.totalTokens]), [['typesafe/jev-1.14-20261014', 50530]]);
  assert.deepEqual(guest.apps.map(app => [app.app, app.totalTokens, app.models.map(one => one.model)]), [['eggclaw-label', 50530, ['typesafe/jev-1.14-20261014']]]);
  assert.ok(Math.abs(guest.cost - 49330 * 0.042 / 1e6) < 1e-9, `折算金额 ${guest.cost}`);
  // 设备归档（coda/token-day）的 i 不放松。
  const archive = i => readArchiveRecord({ id: 'dev/2026-11', body: { v: 3, days: { '2026-11-03': { claude: [{ i, a: 'x', n: [1, 1, 0, 0, 1, 1] }] } } } });
  const kept = i => archive(i).days.flatMap(day => day.rows).length;
  assert.equal(kept('openai-responses'), 1);
  for (const i of ['CustomAPI', 'model-router/source@1/abc']) assert.equal(kept(i), 0, i);
});
