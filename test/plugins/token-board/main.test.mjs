// Token 消耗榜的模块，用假 coda 和假好友网关（friends/social@1）跑：activate 不读任何记录也不抛错；每轮同步把本机用量、这台的状态、镜像来的好友记录整份写进目录
// （coda.replace，写出去的 spec 都按清单里的协议校验）；经网关发布月块日归档、48 小时曲线与借用汇总（去重在网关）；
// 用量默认向好友公开，没有分享开关（设置里没有这一项，模块不读也不听设置）；维护性清理（旧块、旧随机 UUID、失权的借用块）按本机 sourceId 逐条带 id 撤回，绝不按 kind 批量撤回、不动别的设备；没有好友插件时本机统计照常、状态 no_gateway；
// 网关状态（needs_cert、paused、no_identity、queued）如实透传；来源 ID 优先取机器 ID、读不到不抖动、换了以后不双计；对 coda/accord@1 只读 spec.author（没有好友网关时的机主身份）；deactivate 清理干净。
// 模块自己的定时器（首跳、每 10 分钟同步、每分钟曲线、好友变动的去抖）被截下来，由测试直接触发。
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { readFrames, writeFrames } from '@coda-console/protocol/frames';
import { pointProblem } from '@coda-console/protocol/validate';
import { buildArchiveBodies, buildTodayBody, modelName, readTodayRecord } from '../../../plugins/token-board/lib/usage.mjs';
import { summarize } from '../../../plugins/token-board/lib/merge.mjs';
import { applyFrame, sourceKey } from '../../../plugins/token-board/lib/live-source.mjs';
import { createGateway } from '../../../plugins/friends/lib/gateway.mjs';
import { CURVE_INTERVAL_MS, FIRST_SYNC_DELAY_MS, MIRROR_DEBOUNCE_MS, PRICE_RULES, PRICE_TIMEOUT_MS, SYNC_INTERVAL_MS, activate as start, deactivate } from '../../../plugins/token-board/main.mjs';
import { MODELS_DEV_URL, PRICE_URL, mergePrices, officialTable, priceTable, resolvePrice } from '../../../plugins/token-board/lib/prices.mjs';
import { LITELLM } from './litellm.mjs';

// 价目表的 fetch 由测试注入（绝不访问真实网络）：每个假宿主一个，默认是离线。
const fetchers = new WeakMap();
const activate = (coda, options) => start(coda, { fetch: fetchers.get(coda), ...options });

const PROTOCOL = JSON.parse(readFileSync(new URL('../../../plugins/token-board/package.json', import.meta.url), 'utf8')).contributes.protocols[0];
const USAGE_PROTOCOL = PROTOCOL.name;
// 模块自己的定时器：截下来，测试直接触发；别的定时器照旧。
const held = {};
const hold = (ms, fn) => { held[ms] = fn; return { unref() {}, ref() {} }; };
const realSetTimeout = globalThis.setTimeout, realSetInterval = globalThis.setInterval;
globalThis.setTimeout = (fn, ms, ...rest) => (ms === FIRST_SYNC_DELAY_MS || ms === MIRROR_DEBOUNCE_MS ? hold(ms, fn) : realSetTimeout(fn, ms, ...rest));
globalThis.setInterval = (fn, ms, ...rest) => (ms === SYNC_INTERVAL_MS || ms === CURVE_INTERVAL_MS ? hold(ms, fn) : realSetInterval(fn, ms, ...rest));

const AUTHOR = `ed25519:${'a'.repeat(64)}`, FRIEND = `ed25519:${'b'.repeat(64)}`;
// 时钟与时区都固定：榜单的「今天」按本机日历日算，而记录里的日、时钟键是 UTC，用真实时间或本机时区的话，当地午夜附近（以及东八区早晨）这些用例会随跑的时刻变红。
process.env.TZ = 'UTC';
const now = Date.parse('2026-03-18T10:07:30Z');
const startOfBucket = at => Math.floor(at / 600_000) * 600_000;
const counts = { input: 10, output: 5, cacheRead: 100, cacheWrite: 1, turns: 2, reportedTurns: 2 };
const bucket = (start, over = {}) => ({ start, agent: 'claude', model: 'opus', ...counts, ...over });
const mkdir = t => { const dir = mkdtempSync(join(tmpdir(), 'token-board-')); t.after(() => { deactivate(); rmSync(dir, { recursive: true, force: true }); }); return dir; };
const sourceFile = state => JSON.parse(readFileSync(join(state, 'source.json'), 'utf8'));
const sourceIdOf = state => sourceFile(state).sourceId;
const monthOf = at => new Date(at).toISOString().slice(0, 7);
const dayKind = 'coda/token-day', todayKind = 'coda/token-today';
const kindsOf = list => list.map(p => p.kind);
// 把时钟固定在 now：同一个用例里连续同步，曲线窗口不会因为真实时间跨过 :00 / :30 而滚动。
const freeze = t => { mock.timers.enable({ apis: ['Date'], now }); t.after(() => mock.timers.reset()); };
const LENDING = 'friends/agent-lending@1', SOCIAL = 'friends/social@1', SAME = 'magpie/models@1', ROUTER = 'model-router/models@1';
const gone = code => Object.assign(new Error(`没有好友网关：${code}`), { code });
const retracts = host => host.retractCalls.map(call => [call.kind, call.id]);

function fake({ usage = [], records = [], friends, state, previous = [] } = {}) {
  const calls = [], published = [], attempts = [], retractCalls = [], queued = [], touched = new Set(), views = new Map(), own = new Map(), handlers = new Map();
  let version = 0, booted = false;
  for (const key of Object.keys(held)) delete held[key];
  const host = {
    calls, published, attempts, retractCalls, queued, touched, views, records,
    streams: new Map(),        // 模块登记的记录流：名字 → 处理函数
    live: undefined,           // 后端实时流的快照 { buckets, sessions }；undefined 是老后端，没有这条流
    liveOpen: 0,               // 此刻开着几条后端的实时流
    usage,
    appUsage: [],              // 插件自报桶（buckets 的 scope: 'app'，每行带 app）；宿主声明 capabilities.bucketScope 才会被读
    friendUsage: [],           // 好友用本机模型服务的桶（buckets 的 scope: 'friend'）；宿主声明 capabilities.friendScope 才会被读
    bucketReads: [],           // buckets 查询收到的入参
    written: structuredClone(previous),   // 目录里本插件的记录：上次 coda.replace 交出的全集 [{ key, spec }]（重启后留在目录里）
    settingsReads: 0,          // 模块碰了几次设置（读或听）：用量默认公开，没有设置项，应当一直是 0
    replaces: 0,               // replace 调了几次
    replaceError: null,        // 非空就让 replace 抛它
    watches: [],               // 模块对好友网关的订阅回调
    friends: friends ?? [{ node: 'n1', author: FRIEND, status: 'bound' }],
    sameNames: undefined,      // 本机 Magpie 插件给的映射 { [asked]: 名字 }；undefined 是没装 Magpie 插件，Error 是 names 查询失败
    sameServices: ['coda://openai-responses/11111111-2222-3333-4444-555555555555'],   // 本机 Magpie 插件提供的服务（用量行里 tagged 用的那个）
    sameReads: 0,              // names 查询读了几次
    routerNames: undefined,    // 本机模型路由插件给的映射（同上）；undefined 是没装，Error 是 names 查询失败
    routerServices: ['coda://openai-completions/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'],   // 本机模型路由插件提供的服务
    routerReads: 0,
    accord: undefined,         // 本机 coda/accord@1 的记录 { spec: { author } }；undefined 是没有 Accord（not_found），Error 是读它抛这个错
    accordWatches: [],         // 模块对本机 Accord 的订阅回调
    receipts: undefined,       // 本机提供机的 coda/resource-usage 回执（coda/usage@1 的 receipts）；undefined 是老后端（not_found），Error 是读它抛这个错
    receiptPageSize: undefined,   // 回执一页最多给几条（不给就按查询的 limit）
    plugins: undefined,        // 本机已安装的插件 [{ id, spec: { name } }]；undefined 是读不到（not_found）
    usageCapabilities: undefined,   // 提供机记录的 spec.capabilities；undefined 时有回执的用例给 { resourceUsage: true }，没有就是读不到提供机记录
    receiptsLoop: false,       // receipts 查询的游标 A→B→A 绕圈
    receiptsBroken: false,     // receipts 查询永远说还有更多、又不给游标（读不全）
    receiptReads: [],          // receipts 查询收到的入参
    usageWatches: [],          // 模块对提供机状态（coda/usage@1）的订阅回调
    machine: undefined,        // 本机的机器 ID；Error 表示读不到
    executions: gone('forbidden'),   // 本机的借用执行记录（coda/usage@1 的 executions）；Error 是读它抛这个错；默认没有这组权限，借用的用例自己给
    lendingEntries: [],        // 各台好友插件写的借用对照（friends/agent-lending@1）；Error 是列它抛这个错
    gateway: true,             // 好友插件在不在
    listError: null,           // 非空就让列出好友网关抛它
    friendsTruncated: false,   // 网关的 friends 查询带不带（已不再使用的）truncated
    friendsError: null,        // 非空就让网关的 friends 查询抛它
    recordsError: null,        // 非空就让网关的 records 查询抛它
    publishError: null,        // 非空就让 publish 抛它
    publishStates: {},         // { [kind]: 网关对这一类发布给的状态 }，没写的就是 synced
    retractState: null,        // 非空就让 retract 返回这个状态（error 带 error 字样）
    retractStates: {},         // { [记录 id]: 状态 }：只让这一条 retract 返回这个状态
    signedAs: null,            // 非空就让 publish 以这个作者签名（模拟列出之后身份换了）
    failWithdraw: false,       // retract 返回 error
    truncate: false,           // 网关的记录查询都报 truncated，且没有 nextCursor
    recordsLoop: false,        // 网关的记录查询每页一条、游标 A→B→A 绕圈
    pageSize: 200,             // 网关一页最多给几条
    author: AUTHOR,            // 网关当前的作者；null 就是没有身份
    certState: 'active',       // 有身份时的证书状态
    pausedKinds: [],
    fetches: [],               // 拉价目表的调用 { url, options }
    modelsDevFetches: [],
    modelsDev: new Error('offline'),
    litellm: new Error('offline'),   // 价目表的响应体（仿 LiteLLM 的 JSON）；Error 是拉取抛它，{ status } 是 HTTP 失败
    coda: {
      plugin: { id: 'token-board', path: '/plugin', state },
      stream: async (kind, name, handler) => { assert.equal(kind, USAGE_PROTOCOL); host.streams.set(name, handler); return { dispose() { host.streams.delete(name); } }; },
      frames: { read: readFrames, write: writeFrames },
      // 后端的实时流：第一帧是 host.live 给的快照，开着不断。
      openStream: async (ref, name, { signal }) => {
        assert.deepEqual([ref, name], [{ kind: 'coda/usage@1', id: 'local' }, 'live'], '这些用例里只有本机的后端可接');
        if (!host.live) throw gone('not_found');
        host.liveOpen += 1;
        signal.addEventListener('abort', () => { host.liveOpen -= 1; });
        return new Response(new ReadableStream({ start(controller) {
          controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ type: 'snapshot', at: now, ...host.live })}\n`));
          host.liveSend = frame => controller.enqueue(new TextEncoder().encode(`${JSON.stringify(frame)}\n`));
          signal.addEventListener('abort', () => controller.error(signal.reason));
        } }));
      },
      views: { register: (id, provider) => { views.set(id, provider); return { dispose() { views.delete(id); } }; } },
      settings: { get: async () => { host.settingsReads += 1; return {}; }, onChange: () => { host.settingsReads += 1; return { dispose() {} }; } },
      get: async ref => {
        touched.add(ref.kind);
        if (ref.kind !== 'coda/accord@1') throw new Error(`token-board 不该直接 get ${ref.kind}`);
        assert.deepEqual(ref, { kind: 'coda/accord@1', id: 'local' });
        if (host.accord === undefined) throw gone('not_found');
        if (host.accord instanceof Error) throw host.accord;
        return structuredClone(host.accord);
      },
      watch: async (kind, fn, filter) => {
        touched.add(kind);
        assert.ok([SOCIAL, 'coda/usage@1', 'coda/accord@1'].includes(kind), '模块只订阅好友网关、提供机状态与本机 Accord');
        if (kind === 'coda/accord@1') {
          assert.deepEqual(filter, { id: 'local' });
          host.accordWatches.push(fn);
          return { dispose() { host.accordWatches.splice(host.accordWatches.indexOf(fn), 1); } };
        }
        assert.deepEqual(filter, { scope: 'local' });
        if (kind === 'coda/usage@1') {
          host.usageWatches.push(fn);
          return { dispose() { host.usageWatches.splice(host.usageWatches.indexOf(fn), 1); } };
        }
        host.watches.push(fn);
        fn({ type: 'ADDED', id: 'local', entry: {} });   // 现有的先给完，之后才是变化
        return { dispose() { host.watches.splice(host.watches.indexOf(fn), 1); } };
      },
      handle: (kind, operation, fn) => { assert.equal(kind, USAGE_PROTOCOL); handlers.set(operation, fn); return { dispose() { handlers.delete(operation); } }; },
      // 全有或全无：每条 spec 合协议、整条（含外壳）不超过 64 KiB、key 不重复，才写。
      replace: async (kind, items) => {
        assert.equal(kind, USAGE_PROTOCOL);
        if (host.replaceError) throw host.replaceError;
        assert.equal(new Set(items.map(item => item.key)).size, items.length, 'replace 的 key 重复');
        for (const { key, spec } of items) {
          assert.equal(pointProblem(PROTOCOL.spec, spec, 'spec'), null, key);
          assert.ok(Buffer.byteLength(JSON.stringify({ key, spec })) < 64 * 1024 - 1024, `${key} 超限`);
        }
        host.written = structuredClone(items);
        host.replaces += 1;
        return items;
      },
      list: async (kind, filter) => {
        if (kind === LENDING) {
          touched.add(kind);
          assert.equal(filter, undefined, '借用对照读整个目录：执行记录可能要对上同空间别台的');
          if (host.lendingEntries instanceof Error) throw host.lendingEntries;
          return structuredClone(host.lendingEntries);
        }
        if (kind === USAGE_PROTOCOL) {
          if (filter) assert.deepEqual(filter, { scope: 'local' });
          return host.written.map(({ key, spec }) => ({ id: `id-${key}`, key, spec: structuredClone(spec), local: true }));
        }
        touched.add(kind);
        assert.deepEqual(filter, { scope: 'local' });
        if (kind === SAME) {
          if (host.sameNames === undefined) throw gone('not_found');
          return [{ id: 'magpie-1' }];
        }
        if (kind === ROUTER) {
          if (host.routerNames === undefined) throw gone('not_found');
          return [{ id: 'router-1' }];
        }
        if (kind === 'coda/usage@1') {
          if (host.usageCapabilities === undefined && host.receipts === undefined) throw gone('not_found');
          return [{ id: 'local', spec: { capabilities: host.usageCapabilities ?? { resourceUsage: true } } }];
        }
        if (kind === 'coda/plugin@1') {
          if (host.plugins === undefined) throw gone('not_found');
          return structuredClone(host.plugins);
        }
        if (kind === 'coda/machine@1') {
          if (host.machine instanceof Error) throw host.machine;
          return host.machine ? [{ id: 'other-machine', local: false }, { id: host.machine, local: true }] : [];
        }
        assert.equal(kind, SOCIAL);
        if (host.listError) throw host.listError;
        const status = { author: host.author, certState: host.author ? host.certState : 'no_identity', friendCount: host.friends.length, pendingCount: queued.length, pausedKinds: host.pausedKinds };
        return host.gateway ? [{ id: 'local', status }] : [];
      },
      query: async (ref, operation, input, options) => {
        touched.add(ref.kind);
        calls.push([ref.kind, operation, input]);
        if (ref.kind === SAME) {
          assert.deepEqual([ref, operation, input], [{ kind: SAME, id: 'magpie-1' }, 'names', {}]);
          assert.ok(options.timeout > 0, '读映射要有期限');
          host.sameReads += 1;
          if (host.sameNames instanceof Error) throw host.sameNames;
          return { names: host.sameNames, services: host.sameServices, ...(host.sameNormalized === undefined ? {} : { normalized: host.sameNormalized }) };
        }
        if (ref.kind === ROUTER) {
          assert.deepEqual([ref, operation, input], [{ kind: ROUTER, id: 'router-1' }, 'names', {}]);
          assert.ok(options.timeout > 0, '读映射要有期限');
          host.routerReads += 1;
          if (host.routerNames instanceof Error) throw host.routerNames;
          return { names: host.routerNames, services: host.routerServices };
        }
        if (ref.kind === 'coda/usage@1' && operation === 'executions') {
          if (host.executions instanceof Error) throw host.executions;
          const sorted = [...host.executions].sort((a, b) => (a.providerId + a.executionId < b.providerId + b.executionId ? -1 : 1));
          const start = input.after ? sorted.findIndex(f => f.providerId === input.after.providerId && f.executionId === input.after.executionId) + 1 : 0;
          return { facts: structuredClone(sorted.slice(start, start + input.limit)), more: start + input.limit < sorted.length };
        }
        if (ref.kind === 'coda/usage@1' && operation === 'receipts') {
          host.receiptReads.push(structuredClone(input));
          if (host.receipts === undefined) throw gone('not_found');
          if (host.receipts instanceof Error) throw host.receipts;
          if (host.receiptsLoop) return { receipts: [], more: true, nextCursor: input.after === 'A' ? 'B' : 'A' };
          if (host.receiptsBroken) return { receipts: structuredClone(host.receipts.slice(0, 1)), more: true, nextCursor: null };
          const start = input.after ? Number(input.after) : 0, end = start + Math.min(input.limit, host.receiptPageSize ?? input.limit);
          return { receipts: structuredClone(host.receipts.slice(start, end)), more: end < host.receipts.length, nextCursor: end < host.receipts.length ? String(end) : null };
        }
        if (ref.kind === 'coda/usage@1') {
          host.bucketReads.push(structuredClone(input));
          const rows = { app: host.appUsage, friend: host.friendUsage }[input.scope] ?? host.usage;
          if (rows instanceof Error) throw rows;
          return { buckets: rows.filter(b => b.start >= input.from && b.start < input.to), truncated: false };
        }
        assert.deepEqual(ref, { kind: SOCIAL, id: 'local' });
        if (operation === 'friends') {
          if (host.friendsError) throw host.friendsError;
          return { selfAuthor: host.author, certState: host.author ? host.certState : 'no_identity', friends: host.friends, ...(host.friendsTruncated ? { truncated: true } : {}) };
        }
        if (operation === 'outbox') return { author: host.author, certState: host.author ? host.certState : 'no_identity', pausedKinds: host.pausedKinds, pendingCount: queued.length, items: queued.filter(item => item.kind === input.kind).map(item => ({ kind: item.kind, id: item.id, desired: 'publish', state: 'queued' })) };
        assert.equal(operation, 'records');
        if (host.recordsError) throw host.recordsError;
        // 自己经网关发布的记录，每个 (kind, id) 取最新的。
        const all = [...host.records, ...own.values()].filter(r => r.kind === input.kind && (!input.author || r.author === input.author) && (input.id === undefined || r.id === input.id));
        if (host.truncate) return { records: all.slice(0, host.pageSize), truncated: true };
        if (host.recordsLoop) return { records: all.slice(0, 1), truncated: true, nextCursor: input.cursor === 'A' ? 'B' : 'A' };
        const from = input.cursor ? Number(input.cursor) : 0, size = Math.min(input.limit ?? 200, host.pageSize), end = from + size;
        return { records: all.slice(from, end), truncated: end < all.length, ...(end < all.length ? { nextCursor: String(end) } : {}) };
      },
      call: async (ref, operation, input) => {
        touched.add(ref.kind);
        assert.deepEqual(ref, { kind: SOCIAL, id: 'local' });
        const certState = host.author ? host.certState : 'no_identity', author = host.author;
        if (operation === 'publish') {
          attempts.push(structuredClone(input));
          assert.deepEqual(Object.keys(input).sort(), ['body', 'id', 'kind'], '不带 audience，由网关按默认发给好友');
          if (host.publishError) throw host.publishError;
          const key = `${input.kind}\0${input.id}`, prev = own.get(key);
          if (author && prev?.author === author && JSON.stringify(prev.body) === JSON.stringify(input.body)) return { state: 'synced', skipped: true, author };
          const state = !author ? 'no_identity' : host.pausedKinds.includes(input.kind) ? 'paused' : certState !== 'active' ? certState : host.publishStates[input.kind] ?? 'synced';
          if (state !== 'synced') {
            const at = queued.findIndex(item => item.kind === input.kind && item.id === input.id);
            if (at >= 0) queued.splice(at, 1);
            queued.push(structuredClone(input));
            return { state, ...(author ? { author } : {}), ...(state === 'error' ? { error: '网关拒绝了这条' } : {}) };
          }
          const signer = host.signedAs ?? author;
          own.set(key, { author: signer, kind: input.kind, id: input.id, version: ++version, body: structuredClone(input.body), local: true });
          published.push(structuredClone(input));
          return { state: 'synced', author: signer, version };
        }
        assert.equal(operation, 'retract');
        retractCalls.push(structuredClone(input));
        // 真网关省略 id 会按 kind 把同作者的记录全撤了，包括别的设备的：这里直接当事故。
        assert.equal(typeof input.id, 'string', '不许省略 id 按 kind 批量撤回');
        // 网关会取消本机还没发出去的待发项（有没有身份都一样）。
        const waiting = queued.findIndex(item => item.kind === input.kind && item.id === input.id);
        if (waiting >= 0 && !host.failWithdraw && !host.retractState && !host.retractStates[input.id]) queued.splice(waiting, 1);
        if (host.failWithdraw) return { state: 'error', count: 0, error: '撤回失败' };
        const each = host.retractStates[input.id];
        if (each) return { state: each, count: 0, ...(each === 'error' ? { error: '网关拒绝了撤回' } : {}) };
        if (host.retractState) return { state: host.retractState, count: 0, ...(host.retractState === 'error' ? { error: '网关拒绝了撤回' } : {}) };
        if (!author) return { state: 'no_identity', count: 0 };
        if (certState !== 'active') return { state: certState, count: 0, queued: 1 };
        const key = `${input.kind}\0${input.id}`, mine = own.get(key), seeded = host.records.findIndex(r => r.kind === input.kind && r.id === input.id && r.author === author);
        if (mine) own.set(key, { ...mine, version: ++version, body: {} });
        if (seeded >= 0) host.records[seeded] = { ...host.records[seeded], version: ++version, body: {} };
        return { state: 'retracted', count: mine || seeded >= 0 ? 1 : 0 };
      },
    },
    // 首跳、每 10 分钟同步、每分钟曲线：触发模块自己的定时器，等它做完。
    async boot() { booted = true; held[FIRST_SYNC_DELAY_MS]?.(); await host.settle(); },
    async sync() { held[SYNC_INTERVAL_MS]?.(); await host.settle(); },
    async curve() { held[CURVE_INTERVAL_MS]?.(); await host.settle(); },
    async friendsChanged() { for (const fn of [...host.watches]) fn({ type: 'MODIFIED', id: 'local', entry: {} }); },
    async debounced() { held[MIRROR_DEBOUNCE_MS]?.(); await host.settle(); },
    state: () => host.written.find(item => item.key === 'state')?.spec,
    usageRecords: () => host.written.filter(item => item.spec.record === 'usage').map(item => item.spec),
    mirrored: () => host.written.filter(item => item.spec.record === 'mirror').map(item => item.spec),
    // 把写出去的记录当成目录里的条目交给页面的合并函数。
    summary: (from, to) => summarize(host.written.map(({ key, spec }) => ({ owner: 'me', location: 'Mac', local: true, id: key, version: '1', spec })), { from, to }),
    // 旧页面消息的替身：只留这几个，让下面的发布用例照旧读状态、触发同步。
    open() {
      const page = { got: [] };
      page.tell = async message => {
        if (message?.type === 'hello' && !booted) await host.boot();
        else if (message?.type === 'sync') await host.sync();
      };
      page.last = type => (type === 'status' ? host.status() : undefined);
      page.waitFor = async () => { for (let i = 0; i < 200 && !host.state(); i++) await new Promise(r => setTimeout(r, 5)); return host.status(); };
      return page;
    },
    status() { const state = host.state(); return state && { share: state.share, syncState: state.syncState, lastSyncAt: state.lastSyncAt, lastError: state.error }; },
    // 等模块做完：它发出的异步调用（coda 的各个方法与 fetch）都结束，再连着几轮事件循环都没有新的，最多等 5 秒。
    // 不按固定时长等：真网关要读写磁盘，机器忙时比几十毫秒慢，没写完就断言会偶发失败。
    async settle() {
      for (let quiet = 0, end = performance.now() + 5000; quiet < 5 && performance.now() < end;) {
        await new Promise(r => (inflight ? realSetTimeout(r, 1) : setImmediate(r)));
        quiet = inflight ? 0 : quiet + 1;
      }
    },
  };
  // 模块拿到的 coda 套一层计数：调用返回 Promise 的，结束前都算在做（测试之后替换的方法同样计数）。
  let inflight = 0;
  const track = result => { if (result && typeof result.then === 'function') { inflight++; result.then(() => { inflight--; }, () => { inflight--; }); } return result; };
  const counted = target => new Proxy(target, { get(object, key) {
    const value = object[key];
    if (typeof value === 'function') return (...args) => track(value.apply(object, args));
    return value && typeof value === 'object' && !Array.isArray(value) ? counted(value) : value;
  } });
  host.coda = counted(host.coda);
  fetchers.set(host.coda, (url, options) => track((async () => {
    assert.ok(url === PRICE_URL || url === MODELS_DEV_URL, url);
    const [calls, body] = url === MODELS_DEV_URL ? [host.modelsDevFetches, host.modelsDev] : [host.fetches, host.litellm];
    calls.push({ url, options });
    if (body instanceof Error) throw body;
    const status = body.status ?? 200;
    return { ok: status === 200, status, json: async () => structuredClone(body) };
  })()));
  return host;
}
const indexOf = state => JSON.parse(readFileSync(join(state, 'published.json'), 'utf8'));
// 首跳：读设置、同步一次。
async function openAndSync(host) {
  const page = host.open();
  await host.boot();
  return page;
}

test('activate 不读任何记录、不抛错，登记页面；deactivate 清干净', async t => {
  const state = mkdir(t), host = fake({ state });
  assert.equal(activate(host.coda), undefined, 'activate 不返回要等的东西');
  assert.deepEqual([...host.views.keys()], ['board']);
  assert.deepEqual(host.calls, [], 'activate 里没有查询');
  assert.equal(host.published.length, 0);
  assert.match(sourceIdOf(state), /^[0-9a-f-]{36}$/);
  deactivate();
  assert.equal(host.views.size, 0);
  deactivate();
});

test('sourceId 重启后不变；没有状态目录也能激活', async t => {
  const state = mkdir(t);
  activate(fake({ state }).coda);
  const first = sourceIdOf(state);
  deactivate();
  activate(fake({ state }).coda);
  assert.equal(sourceIdOf(state), first);
  deactivate();
  activate(fake({ state: null }).coda);
  deactivate();
});

test('默认公开：经网关发布月块日归档与 48 小时曲线（只给 kind、id、body），去重在网关，内容变了才有新写入', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now);
  const host = fake({ state, usage: [bucket(at)] });
  activate(host.coda);
  const page = await openAndSync(host);
  const sourceId = sourceIdOf(state);
  assert.deepEqual(kindsOf(host.published), [dayKind, todayKind]);
  const [day, today] = host.published;
  assert.equal(day.id, `${sourceId}/${monthOf(at)}`);
  assert.deepEqual(day.body, buildArchiveBodies([bucket(at)])[monthOf(at)]);
  assert.deepEqual(day.body.days[new Date(at).toISOString().slice(0, 10)].claude.find(row => row.m === 'opus').n, [10, 5, 100, 1, 2, 2]);
  assert.equal(today.id, sourceId);
  assert.equal(today.body.slotMs, 1_800_000);
  assert.deepEqual(today.body.slots[Math.floor(at / 1_800_000) * 1_800_000].claude.find(row => row.m === 'opus').n, [10, 5, 100, 1, 2, 2]);
  assert.equal(page.last('status').syncState, 'synced');
  // 再同步：网关报已同步过（skipped），没有新写入。
  page.tell({ type: 'sync' });
  await host.settle();
  assert.equal(host.published.length, 2);
  assert.equal(host.attempts.length, 4);
  // 用量变了：两条都有新写入。
  host.usage = [bucket(at, { input: 11 })];
  page.tell({ type: 'sync' });
  await host.settle();
  assert.deepEqual(kindsOf(host.published.slice(2)), [dayKind, todayKind]);
  assert.equal(page.last('status').lastError, null);
  assert.equal(page.last('status').syncState, 'synced');
  assert.ok(page.last('status').lastSyncAt > 0);
  assert.ok(existsSync(join(state, 'published.json')));
  assert.deepEqual(Object.keys(indexOf(state)).map(key => key.slice(AUTHOR.length + 1)).sort(), [`${dayKind}:${sourceId}/${monthOf(at)}`, `${todayKind}:${sourceId}`]);
});

test('协议没有操作：页面不能开关分享，模块也不注册 set-share', async t => {
  const manifest = JSON.parse(readFileSync(new URL('../../../plugins/token-board/package.json', import.meta.url), 'utf8'));
  const protocol = manifest.contributes.protocols[0];
  assert.deepEqual(protocol.operations, {});
  assert.deepEqual(Object.keys(protocol.capabilities), ['read']);
  assert.deepEqual(manifest.uses['token-board/usage@1'], ['read']);
  assert.equal(manifest.contributes.configuration, undefined, '没有 token-board.share 或别的设置项');
  const host = fake({ state: mkdir(t) }), registered = [], handle = host.coda.handle;
  host.coda.handle = (kind, operation, fn) => { registered.push(operation); return handle(kind, operation, fn); };
  activate(host.coda);
  await host.boot();
  assert.deepEqual(registered, []);
});

// ——— 默认公开：没有分享开关 ———

test('没有设置项：清单不贡献 token-board.share，模块不读也不听设置；本机状态记录固定写 share: true、withdrawal: null，并如实反映同步状态', async t => {
  freeze(t);
  const manifest = JSON.parse(readFileSync(new URL('../../../plugins/token-board/package.json', import.meta.url), 'utf8'));
  assert.equal(manifest.contributes.configuration, undefined);
  assert.ok(!JSON.stringify(manifest).includes('token-board.share'));
  assert.match(manifest.description, /默认向好友公开/);
  assert.ok(manifest.contributes.protocols[0].spec.properties.share && manifest.contributes.protocols[0].spec.properties.withdrawal && manifest.contributes.protocols[0].spec.properties.syncState.enum.includes('disabled'), '状态记录的 schema 留着旧机写出的字段');
  const host = fake({ state: mkdir(t), usage: [bucket(startOfBucket(now))] });
  activate(host.coda);
  await host.boot();
  await host.sync();
  assert.equal(host.settingsReads, 0, '不读设置、不听设置');
  assert.deepEqual([host.state().share, host.state().withdrawal, host.state().syncState], [true, null, 'synced']);
  // 同步状态照实：没有网关、没有身份、证书过期、暂停、排队、出错，share 与 withdrawal 都不变。
  for (const [setup, expected] of [[h => { h.gateway = false; }, 'no_gateway'], [h => { h.gateway = true; h.author = null; }, 'no_identity'], [h => { h.author = AUTHOR; h.certState = 'needs_cert'; }, 'needs_cert'],
    [h => { h.certState = 'active'; h.pausedKinds = [dayKind, todayKind]; }, 'paused'], [h => { h.pausedKinds = []; h.publishStates = { [dayKind]: 'queued' }; }, 'queued'], [h => { h.publishStates = { [dayKind]: 'error' }; }, 'error']]) {
    setup(host);
    host.usage = [bucket(startOfBucket(now), { input: 1000 + (host.attempts.length) })];
    await host.sync();
    assert.deepEqual([host.state().syncState, host.state().share, host.state().withdrawal], [expected, true, null], expected);
  }
});

test('旧版升级：目录里留着关了分享的旧状态记录与关分享时写下的 prefs.json（share: false），升级后照样自动发布，状态记录被新的固定值取代，prefs.json 不再读也不再写', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now);
  writeFileSync(join(state, 'prefs.json'), JSON.stringify({ share: false }));
  const before = readFileSync(join(state, 'prefs.json'), 'utf8');
  const old = { record: 'state', share: false, syncState: 'disabled', lastSyncAt: null, error: null, withdrawal: { state: 'queued', error: null }, author: AUTHOR, friends: [] };
  const host = fake({ state, usage: [bucket(at)], previous: [{ key: 'state', spec: old }] });
  activate(host.coda);
  await host.boot();
  assert.deepEqual(kindsOf(host.published), [dayKind, todayKind], 'prefs.json 里的 share: false 不再算数：照样发布');
  assert.deepEqual(host.state(), { record: 'state', share: true, syncState: 'synced', lastSyncAt: now, error: null, withdrawal: null, author: AUTHOR, friends: [FRIEND], receiptsIncomplete: false, provider: sourceIdOf(state) });
  assert.equal(readFileSync(join(state, 'prefs.json'), 'utf8'), before, 'prefs.json 原样留着，模块不再碰它');
  assert.deepEqual(host.retractCalls, [], '不撤回任何东西');
});

test('旧版关分享后留下的待撤：本机索引里还记着当前 ID、网关里是撤回过的空记录，升级后首次同步直接对当前 ID 正常发布覆盖，不再撤回', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now), month = monthOf(at);
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, 'source.json'), JSON.stringify({ source: 'machine', sourceId: 'machine-1', legacy: [] }));
  writeFileSync(join(state, 'prefs.json'), JSON.stringify({ share: false }));
  const keys = [`${AUTHOR}:${dayKind}:machine-1/${month}`, `${AUTHOR}:${todayKind}:machine-1`];
  writeFileSync(join(state, 'published.json'), JSON.stringify(Object.fromEntries(keys.map(key => [key, true]))));
  const records = [{ author: AUTHOR, kind: dayKind, id: `machine-1/${month}`, version: 7, local: true, body: {} }, { author: AUTHOR, kind: todayKind, id: 'machine-1', version: 7, local: true, body: {} }];
  const host = fake({ state, usage: [bucket(at)], records });
  host.machine = 'machine-1';
  activate(host.coda);
  await host.boot();
  assert.deepEqual(host.published.map(one => [one.kind, one.id]), [[dayKind, `machine-1/${month}`], [todayKind, 'machine-1']], '对当前 ID 正常 publish 覆盖');
  assert.ok(host.published.every(one => Object.keys(one.body).length > 0), '发的是真数据，不是撤回的空记录');
  assert.deepEqual(host.retractCalls, []);
  assert.deepEqual(Object.keys(indexOf(state)).sort(), keys.sort());
  assert.deepEqual([host.state().syncState, host.state().withdrawal], ['synced', null]);
});

test('借用块的清理只在快照完整或明确失权时做：直接对端因预算被省略不触发任何撤回，同步稳定后不再有撤回；读不成留着上次的块', async t => {
  freeze(t);
  // 一周里 40 位好友借来的借用，在小预算下对端放不下：块回退成基础汇总并标 budget。
  const friends = Array.from({ length: 40 }, (_, i) => `ed25519:${String(i + 1).padStart(64, '0')}`), RUNTIME = RUNTIME_ID;
  const host = fake({ state: mkdir(t), usage: [bucket(startOfBucket(now))] });
  host.lendingEntries = [{ local: false, status: { lent: [], borrowed: friends.map((friend, i) => ({ providerId: RUNTIME, authorizationId: `g${i}`, friend, agent: 'claude-sdk', title: `授权 ${i}`, available: true })) } }];
  const start = Date.UTC(2026, 2, 1);
  host.executions = friends.flatMap((_, i) => Array.from({ length: 48 }, (_, h) => ({ providerId: RUNTIME, executionId: `e-${i}-${h}`, authorizationId: `g${i}`, startedAt: start + h * 3_600_000 + 60_000, endedAt: start + h * 3_600_000 + 61_000, state: 'completed',
    usage: { asked: 'm', input: 1 + i, output: 1 } })));
  activate(host.coda);
  await host.boot();
  const sourceId = sourceIdOf(host.coda.plugin.state), sent = () => host.published.filter(item => item.kind === lendingKind);
  assert.ok(sent().every(item => item.body.peers?.length === 40 && !item.body.peerDetailOmitted), '数据不大时默认预算里放得下完整对端');
  // 把数据放大到放不下：这一块省略对端。
  host.executions = friends.flatMap((_, i) => Array.from({ length: 24 * 7 }, (_, h) => ({ providerId: RUNTIME, executionId: `e-${i}-${h}`, authorizationId: `g${i}`, startedAt: start + h * 3_600_000 + 60_000, endedAt: start + h * 3_600_000 + 61_000, state: 'completed',
    usage: { asked: `m-${h % 3}`, input: 1 + i, output: 1 } })));
  await host.sync();
  const omitted = sent().filter(item => item.body.peerDetailOmitted === 'budget');
  assert.ok(omitted.length > 0, '放不下：块回退成基础汇总，标 budget');
  assert.ok(omitted.every(item => !('peers' in item.body) && !('peerRows' in item.body) && item.body.rows.length > 0 && Buffer.byteLength(JSON.stringify(item.body)) <= 60 * 1024));
  const afterOmit = host.retractCalls.length;
  // 稳定之后再同步：不再有任何撤回（省略对端本身不是撤回的理由）。
  await host.sync();
  await host.sync();
  assert.equal(host.retractCalls.length, afterOmit);
  assert.ok(retracts(host).every(([kind, id]) => kind === lendingKind && id.startsWith(`${sourceId}/2026-03`)), '撤回只会是同月不再用的旧块（拆法变了），不会是现用的块');
  const current = new Set(sent().slice(-omitted.length).map(item => item.id));
  assert.ok(retracts(host).every(([, id]) => !current.has(id)), '现用的块一块也没被撤');
  // 瞬时读不成：留着上次的块，不撤。
  host.executions = Object.assign(new Error('boom'), { code: 'internal' });
  await host.sync();
  assert.equal(host.retractCalls.length, afterOmit);
});

// ——— 没有好友插件 ———

for (const [name, setup] of [
  ['list 报 not_found', host => { host.listError = gone('not_found'); }],
  ['list 报 forbidden', host => { host.listError = gone('forbidden'); }],
  ['list 报 service_unavailable', host => { host.listError = gone('service_unavailable'); }],
  ['list 返回 []', host => { host.gateway = false; }],
]) {
  test(`没有好友插件（${name}）：本机统计与 48 小时曲线照常、零报错；同步状态报 no_gateway，不伪造 synced`, async t => {
    freeze(t);
    const state = mkdir(t), host = fake({ state, usage: [bucket(startOfBucket(now))] });
    setup(host);
    activate(host.coda);
    await host.boot();
    await host.sync();
    assert.equal(host.state().syncState, 'no_gateway');
    assert.equal(host.state().error, null);
    assert.equal(host.state().lastSyncAt, null, '不覆盖上次同步时间');
    assert.equal(host.attempts.length, 0);
    assert.equal(host.state().author, null);
    assert.deepEqual(host.state().friends, []);
    assert.deepEqual(host.mirrored(), []);
    const { mine, board } = host.summary(startOfBucket(now) - 86_400_000, now + 1);
    assert.equal(mine.totalTokens, 116);
    assert.deepEqual(board.entries, []);
    assert.deepEqual(host.usageRecords().map(spec => [spec.kind, spec.author]), [[dayKind, null], [todayKind, null]], '没有身份：本机用量照写，作者为 null');
    assert.deepEqual(host.calls.filter(([kind]) => kind === SOCIAL), []);
  });
}

test('本机用量记录盖住最近 32 天：页面按自己的窗口取，当地午夜之前的用量落在「今天」之外、近 7 天之内', async t => {
  freeze(t);
  const midnight = new Date(new Date(now).getFullYear(), new Date(now).getMonth(), new Date(now).getDate()).getTime();
  const state = mkdir(t), host = fake({ state, usage: [bucket(startOfBucket(midnight - 3_600_000))] });
  activate(host.coda);
  await host.boot();
  assert.equal(host.summary(midnight, now + 1).mine.totalTokens, 0, '「今天」从看页面这台的当地午夜起算，不含这条');
  assert.equal(host.summary(midnight - 7_200_000, now + 1).mine.totalTokens, 116);
  assert.equal(host.summary(midnight - 6 * 86_400_000, now + 1).mine.totalTokens, 116);
});

// ——— 网关状态透传 ———

test('没有身份：发布得到 no_identity，同步不报错；榜单没有好友但本机统计与曲线照常；网关替没有身份的本机排着待发项', async t => {
  freeze(t);
  const state = mkdir(t), host = fake({ state, usage: [bucket(startOfBucket(now))] });
  host.author = null;
  host.friends = [];
  activate(host.coda);
  const page = await openAndSync(host);
  assert.equal(page.last('status').lastError, null);
  assert.equal(page.last('status').syncState, 'no_identity');
  assert.equal(host.published.length, 0);
  assert.equal(host.queued.length, 2, '交给网关排队');
  assert.equal(host.state().author, null);
  assert.equal(host.summary(startOfBucket(now) - 86_400_000, now + 1).mine.totalTokens, 116);
  assert.deepEqual(host.usageRecords().map(spec => spec.author), [null, null], '没有身份：只含无身份的行，作者为 null');
});

test('证书过期：统计与曲线照常，网关排队，同步状态 needs_cert、不记同步时间；续签后下一次同步报 synced', async t => {
  const state = mkdir(t), at = Date.UTC(2026, 10, 20, 10, 5);
  mock.timers.enable({ apis: ['Date'], now: at });
  t.after(() => mock.timers.reset());
  // 上个月与本月各有用量：两个月块 + 一条曲线。
  const host = fake({ state, usage: [bucket(Date.UTC(2026, 9, 25, 3, 0)), bucket(Date.UTC(2026, 10, 20, 10, 0))] });
  host.certState = 'needs_cert';
  activate(host.coda);
  const page = await openAndSync(host);
  assert.equal(host.attempts.length, 3, '三条都交给网关，由它排队');
  assert.equal(host.published.length, 0);
  assert.equal(host.queued.length, 3);
  assert.equal(page.last('status').syncState, 'needs_cert');
  assert.equal(page.last('status').lastError, null);
  assert.equal(page.last('status').lastSyncAt, null);
  assert.equal(host.summary(at - 30 * 86_400_000, at + 1).mine.totalTokens, 232, '统计照常');
  assert.equal(host.summary(at - 86_400_000, at + 1).mine.totalTokens, 116);
  assert.equal(host.state().author, AUTHOR);

  host.certState = 'active';
  page.tell({ type: 'sync' });
  await host.settle();
  assert.deepEqual(host.published.map(p => [p.kind, p.id.slice(-7)]), [[dayKind, '2026-10'], [dayKind, '2026-11'], [todayKind, sourceIdOf(state).slice(-7)]]);
  assert.equal(page.last('status').syncState, 'synced');
  assert.ok(page.last('status').lastSyncAt > 0);
});

test('网关状态透传：error > no_identity > needs_cert > paused > queued > synced；paused 来自网关的 pausedKinds', async t => {
  freeze(t);
  const state = mkdir(t), host = fake({ state, usage: [bucket(startOfBucket(now))] });
  activate(host.coda);
  let first = true;
  const sync = async () => { if (first) { first = false; await host.boot(); } else await host.sync(); return host.status(); };
  // 暂停了日归档：曲线照发，整体是 paused，不报错，页面照样有榜。
  host.pausedKinds = [dayKind];
  let status = await sync();
  assert.equal(status.syncState, 'paused');
  assert.equal(status.lastError, null);
  assert.deepEqual(kindsOf(host.published), [todayKind]);
  assert.equal(host.usageRecords().length, 2, '状态不影响本机用量记录');
  host.pausedKinds = [];
  // queued：网关接收但没发出。
  host.publishStates = { [dayKind]: 'queued' };
  status = await sync();
  assert.equal(status.syncState, 'queued');
  assert.equal(status.lastSyncAt, null);
  // queued 与 paused 并存：paused 更要紧。
  host.pausedKinds = [todayKind];
  host.usage = [bucket(startOfBucket(now), { input: 12 })];
  status = await sync();
  assert.equal(status.syncState, 'paused');
  host.pausedKinds = [];
  // 一条 error 压过其他。
  host.publishStates = { [dayKind]: 'error', [todayKind]: 'queued' };
  host.usage = [bucket(startOfBucket(now), { input: 13 })];
  status = await sync();
  assert.equal(status.syncState, 'error');
  assert.match(status.lastError, /发布 .* 失败：网关拒绝了这条/);
  // publish 抛错也是 error，不拖垮同步。
  host.publishStates = {};
  host.publishError = new Error('网关挂了');
  status = await sync();
  assert.equal(status.syncState, 'error');
  assert.match(status.lastError, /网关挂了/);
  host.publishError = null;
  status = await sync();
  assert.equal(status.syncState, 'synced');
  assert.equal(status.lastError, null);
  assert.ok(status.lastSyncAt > 0);
  // 没有新记录可发（网关全部 skipped）：依网关的 certState / pausedKinds 判定。
  host.certState = 'needs_cert';
  assert.equal((await sync()).syncState, 'needs_cert');
  host.certState = 'active';
  host.pausedKinds = [todayKind];
  assert.equal((await sync()).syncState, 'paused');
  host.pausedKinds = [];
  assert.equal((await sync()).syncState, 'synced');
});

// ——— 来源 ID 与旧记录 ———

test('来源 ID：优先取 coda/machine@1 的本机 ID，读不到时沿用旧的不抖动，旧随机 UUID 记进 legacy', async t => {
  const state = mkdir(t);
  const host = fake({ state, usage: [bucket(startOfBucket(now))] });
  host.machine = new Error('machine 还没就绪');
  activate(host.coda);
  const first = sourceIdOf(state);
  assert.equal(sourceFile(state).source, 'random');
  let started = false;
  const board = async () => { if (started) await host.sync(); else { started = true; await host.boot(); } };
  await board();
  await board();
  assert.deepEqual(sourceFile(state), { source: 'random', sourceId: first, legacy: [] }, '临时失败不重新生成');
  host.machine = '';
  await board();
  assert.equal(sourceIdOf(state), first, '没有本机条目也沿用');
  host.machine = 'machine-1';
  await board();
  assert.deepEqual(sourceFile(state), { source: 'machine', sourceId: 'machine-1', legacy: [first] });
  host.machine = new Error('又读不到了');
  await board();
  assert.deepEqual(sourceFile(state), { source: 'machine', sourceId: 'machine-1', legacy: [first] });
  // 重启后还是它；旧版只有 { sourceId } 的文件也能读。
  deactivate();
  activate(fake({ state }).coda);
  assert.equal(sourceIdOf(state), 'machine-1');
  deactivate();
  writeFileSync(join(state, 'source.json'), JSON.stringify({ sourceId: first }));
  activate(fake({ state }).coda);
  assert.deepEqual(sourceFile(state), { sourceId: first }, '读旧文件不改写它');
});

test('从随机 UUID 换成机器 ID：同一台机器的旧记录不被当成第二台，同根兄弟机器照常并入，同步时逐条（带 id）撤回旧记录', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now), old = '11111111-2222-3333-4444-555555555555';
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, 'source.json'), JSON.stringify({ sourceId: old }));
  const mine = bucket(at), tablet = bucket(at, { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0, turns: 5, reportedTurns: 5 });
  const records = [
    { author: AUTHOR, kind: dayKind, id: `${old}/${monthOf(at)}`, version: 1, local: false, body: buildArchiveBodies([mine])[monthOf(at)] },
    { author: AUTHOR, kind: todayKind, id: old, version: 1, local: false, body: buildTodayBody([mine], { now }) },
    { author: AUTHOR, kind: dayKind, id: `tablet/${monthOf(at)}`, version: 1, local: false, body: buildArchiveBodies([tablet])[monthOf(at)] },
    { author: AUTHOR, kind: todayKind, id: 'tablet', version: 1, local: false, body: buildTodayBody([tablet], { now }) },
  ];
  const host = fake({ state, usage: [mine], records });
  host.machine = 'machine-1';
  activate(host.coda);
  const page = await openAndSync(host);
  assert.deepEqual(sourceFile(state), { source: 'machine', sourceId: 'machine-1', legacy: [old] });
  assert.deepEqual(host.mirrored().map(spec => [spec.kind, spec.id]).sort(), [[dayKind, `tablet/${monthOf(at)}`], [todayKind, 'tablet']].sort(), '镜像里没有本机的，也没有旧 UUID 的旧记录，只有兄弟机器的');
  const me = host.summary(startOfBucket(now) - 86_400_000, now + 1).board.entries.find(entry => entry.self);
  assert.equal(me.totalTokens, 116 + 1000, '本机一次 + 兄弟机器，不含旧 UUID 的旧记录');
  assert.deepEqual(host.usageRecords().map(spec => spec.sourceId), ['machine-1', 'machine-1']);
  assert.deepEqual(host.usageRecords()[0].legacy, [old], '本机用量记录带着弃用的旧来源 ID');
  assert.deepEqual(host.published.map(p => p.id), [`machine-1/${monthOf(at)}`, 'machine-1']);
  assert.deepEqual(retracts(host).sort(), [[dayKind, `${old}/${monthOf(at)}`], [todayKind, old]].sort());
  assert.ok(!retracts(host).some(([, id]) => id.includes('tablet')));
  assert.equal(page.last('status').syncState, 'synced');
  // 撤回过的不再撤。
  const count = host.retractCalls.length;
  await host.sync();
  assert.equal(host.retractCalls.length, count);
  assert.equal(host.published.length, 2);
});

test('分享时月块拆法变了，同月不再用的旧块被逐条撤回', async t => {
  const state = mkdir(t), at = Date.UTC(2026, 10, 20, 10, 5);
  mock.timers.enable({ apis: ['Date'], now: at });
  t.after(() => mock.timers.reset());
  const big = [];
  for (let d = 1; d <= 20; d++) for (let m = 0; m < 50; m++) big.push(bucket(Date.UTC(2026, 10, d, 1), { model: `model-${m}-${'x'.repeat(30)}` }));
  const host = fake({ state, usage: [bucket(Date.UTC(2026, 10, 1, 1))] });
  activate(host.coda);
  const page = await openAndSync(host);
  const sourceId = sourceIdOf(state);
  assert.deepEqual(host.published.map(p => p.id), [`${sourceId}/2026-11`, sourceId]);
  host.usage = big;
  page.tell({ type: 'sync' });
  await host.settle();
  assert.deepEqual(host.published.slice(2).filter(p => p.kind === dayKind).map(p => p.id), [`${sourceId}/2026-11-1`, `${sourceId}/2026-11-2`]);
  assert.deepEqual(retracts(host), [[dayKind, `${sourceId}/2026-11`]]);
  assert.ok(!Object.keys(indexOf(state)).some(key => key.endsWith(`${sourceId}/2026-11`)));
});

test('旧 UUID 撤回：本机记着发过但远端没查到的也撤；查询被截断或撤回失败不报成功，留着下次再清', async t => {
  freeze(t);
  const state = mkdir(t), old = '11111111-2222-3333-4444-555555555555', month = monthOf(now);
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, 'source.json'), JSON.stringify({ sourceId: old }));
  writeFileSync(join(state, 'published.json'), JSON.stringify({ [`${AUTHOR}:${dayKind}:${old}/${month}`]: 'x', [`${AUTHOR}:${todayKind}:${old}`]: 'x' }));
  const records = [];
  const host = fake({ state, usage: [bucket(startOfBucket(now))], records });
  host.machine = 'machine-1';
  host.truncate = true;
  activate(host.coda);
  const page = await openAndSync(host);
  assert.deepEqual(retracts(host).sort(), [[dayKind, `${old}/${month}`], [todayKind, old]].sort(), '远端一条都没查到，也按本机记录撤回');
  assert.match(page.last('status').lastError, /没能查全/);
  assert.equal(page.last('status').syncState, 'error');
  // 查全了，但这回撤回失败：仍不报成功。
  host.truncate = false;
  host.failWithdraw = true;
  host.retractCalls.length = 0;
  records.push({ author: AUTHOR, kind: dayKind, id: `${old}/${month}`, version: 1, local: false, body: buildArchiveBodies([bucket(startOfBucket(now))])[month] });
  page.tell({ type: 'sync' });
  await host.settle();
  assert.match(page.last('status').lastError, /撤回 .* 失败/);
  assert.equal(page.last('status').syncState, 'error');
  // 恢复后下一次同步补清，报成功。
  host.failWithdraw = false;
  page.tell({ type: 'sync' });
  await host.settle();
  assert.equal(page.last('status').lastError, null);
  assert.equal(page.last('status').syncState, 'synced');
  assert.ok(retracts(host).some(([kind]) => kind === dayKind));
});

test('兼容 0.2.0 的 published.json（键带作者、值是内容 hash）：换成机器 ID 后只撤回当前作者、旧来源 ID 名下的记录，别的作者与别的设备不动', async t => {
  freeze(t);
  const state = mkdir(t), other = `ed25519:${'c'.repeat(64)}`;
  mkdirSync(state, { recursive: true });
  const id = 'machine-1';
  writeFileSync(join(state, 'source.json'), JSON.stringify({ source: 'machine', sourceId: 'machine-2', legacy: [id] }));
  writeFileSync(join(state, 'published.json'), JSON.stringify({
    [`${AUTHOR}:${dayKind}:${id}/2026-11`]: 'a'.repeat(64), [`${AUTHOR}:${todayKind}:${id}`]: 'b'.repeat(64),
    [`${other}:${todayKind}:${id}`]: 'c'.repeat(64), [`${AUTHOR}:${todayKind}:other-machine`]: 'd'.repeat(64),
  }));
  const host = fake({ state, usage: [bucket(startOfBucket(now))] });
  host.truncate = true;
  activate(host.coda);
  await host.boot();
  assert.deepEqual(retracts(host).sort(), [[dayKind, `${id}/2026-11`], [todayKind, id]].sort());
  assert.equal(host.retractCalls.every(call => Object.keys(call).sort().join() === 'id,kind'), true);
});

// ——— 多机隔离撤回 ———

test('多机隔离：同一作者名下本机、other-machine、legacy UUID 的记录并存，旧来源清理只对 legacy 带 id 逐条调用，绝不省略 id，绝不撤本机新发的、other-machine 与好友的', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now), old = '11111111-2222-3333-4444-555555555555', month = monthOf(at);
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, 'source.json'), JSON.stringify({ sourceId: old }));
  const body = buildArchiveBodies([bucket(at)])[month], curve = buildTodayBody([bucket(at)], { now });
  const records = [
    { author: AUTHOR, kind: dayKind, id: `${old}/${month}`, version: 1, local: true, body },
    { author: AUTHOR, kind: todayKind, id: old, version: 1, local: true, body: curve },
    { author: AUTHOR, kind: dayKind, id: `other-machine/${month}`, version: 1, local: false, body },
    { author: AUTHOR, kind: todayKind, id: 'other-machine', version: 1, local: false, body: curve },
    { author: AUTHOR, kind: todayKind, id: 'machine-1x', version: 1, local: false, body: curve },     // 前缀像本机但不是
    { author: FRIEND, kind: todayKind, id: 'machine-1', version: 1, local: false, body: curve },        // 好友的同名 ID 也不是
  ];
  const host = fake({ state, usage: [bucket(at)], records });
  host.machine = 'machine-1';
  activate(host.coda);
  const page = await openAndSync(host);
  const calls = host.retractCalls;
  assert.ok(calls.every(call => typeof call.id === 'string' && call.id && Object.keys(call).sort().join() === 'id,kind'), '每次都带 id，只有 kind 和 id');
  assert.deepEqual(retracts(host).map(([, id]) => id).sort(), [`${old}/${month}`, old].sort(), '只撤旧来源（legacy）的两条');
  assert.ok(!retracts(host).some(([, id]) => id.includes('other-machine') || id === 'machine-1x' || id.startsWith('machine-1')));
  for (const record of host.records.filter(r => ['other-machine', 'machine-1x'].some(name => r.id.includes(name)) || r.author === FRIEND)) assert.ok(Object.keys(record.body).length > 0, `${record.author.slice(8, 12)} ${record.id} 被误撤`);
  assert.deepEqual(Object.keys(indexOf(state)).map(key => key.slice(AUTHOR.length + 1)).sort(), [`${dayKind}:machine-1/${month}`, `${todayKind}:machine-1`].sort(), '索引里只剩本机新发的，旧来源的已撤清');
  assert.equal(page.last('status').lastError, null);
});

// ——— 榜单 ———

// 本机桶按 person（这台后端的根身份）归属：当前身份与无身份（空字符串）的行算当前作者的，别的身份的行不算，也不进以它签名的记录。
const OTHER = `ed25519:${'c'.repeat(64)}`;
const tagged = (at, person, over = {}) => bucket(at, { person, service: 'coda://openai-responses/11111111-2222-3333-4444-555555555555', asked: 'gpt-5', served: null, model: undefined, input: 1000, output: 0, cacheRead: 0, cacheWrite: 0, ...over });

const win = () => [startOfBucket(now) - 86_400_000, now + 1];
const slotsTotal = spec => readTodayRecord({ id: spec.id, body: spec.body }).slots.reduce((n, slot) => n + slot.rows.reduce((m, row) => m + row.input + row.output + row.cacheRead + row.cacheWrite, 0), 0);

test('目录里的记录：状态、本机用量（月块日归档与 48 小时曲线）、镜像，合起来是一份全集，每条都合协议', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now);
  const host = fake({ state, usage: [bucket(at), bucket(Date.UTC(2026, 1, 3, 4))], records: [{ author: FRIEND, kind: todayKind, id: 'phone', version: 4, local: false, body: buildTodayBody([bucket(at)], { now }) }] });
  activate(host.coda);
  assert.equal(host.replaces, 0, '启动时不写，等首跳读完设置和好友');
  await host.boot();
  const sourceId = sourceIdOf(state);
  assert.equal(host.replaces >= 1, true);
  assert.deepEqual(host.written.map(item => item.key).filter(key => !key.startsWith('mirror/')).sort(), ['prices', 'state', `usage/${dayKind}/${sourceId}/2026-02`, `usage/${dayKind}/${sourceId}/2026-03`, `usage/${todayKind}/${sourceId}`].sort());
  assert.deepEqual(host.state(), { record: 'state', share: true, syncState: 'synced', lastSyncAt: now, error: null, withdrawal: null, author: AUTHOR, friends: [FRIEND], receiptsIncomplete: false, provider: sourceIdOf(state) });
  const [archive] = host.usageRecords().filter(spec => spec.id === `${sourceId}/${monthOf(at)}`);
  assert.deepEqual(archive, { record: 'usage', kind: dayKind, id: `${sourceId}/${monthOf(at)}`, author: AUTHOR, sourceId, legacy: [], body: buildArchiveBodies([bucket(at)])[monthOf(at)] });
  assert.deepEqual(host.usageRecords().find(spec => spec.kind === todayKind).body, buildTodayBody([bucket(at)], { now }));
  assert.deepEqual(host.mirrored(), [{ record: 'mirror', author: FRIEND, kind: todayKind, id: 'phone', version: 4, body: buildTodayBody([bucket(at)], { now }) }]);
  // 记录是投影：重启后（新的模块实例）同样的状态给出同样的全集。
  const before = host.written;
  deactivate();
  const again = fake({ state, usage: [bucket(at), bucket(Date.UTC(2026, 1, 3, 4))], records: host.records });
  activate(again.coda);
  await again.boot();
  assert.deepEqual(again.written.map(item => item.key).sort(), before.map(item => item.key).sort());
});

test('只写当前作者与无身份的行：别的 person 的行不进本机用量记录，状态里的作者就是网关的', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now);
  const host = fake({ state, usage: [tagged(at, AUTHOR), tagged(at, ''), tagged(at, OTHER, { input: 50_000 }), tagged(at, AUTHOR, { served: 'gpt-5-2025', input: 20 })] });
  activate(host.coda);
  await host.boot();
  const { mine } = host.summary(...win());
  assert.equal(mine.input, 2020, '自己的、无身份的算，别人的 50000 不算');
  assert.deepEqual(mine.models.map(m => [m.model, m.input]), [['gpt-5', 2000], ['gpt-5-2025', 20]]);
  assert.equal(slotsTotal(host.usageRecords().find(spec => spec.kind === todayKind)), 2020, '曲线也一样');
});

test('读不到身份（没装好友插件）：没有作者可归属，本机用量不按身份切，作者为 null', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now);
  const host = fake({ state, usage: [bucket(at), tagged(at, AUTHOR), tagged(at, OTHER)] });
  host.gateway = false;
  activate(host.coda);
  await host.boot();
  assert.equal(host.summary(...win()).mine.input, 10, '带 person 的未签桶（访客或他人）不算机主自用，只留没有 person 的行');
  assert.deepEqual(host.usageRecords().map(spec => spec.author), [null, null]);
});

test('停用好友网关：机主身份取本机 coda/accord@1 的 spec.author——机主带 person 的桶与匿名桶保留，访客的未签桶剔除；Accord 读不到或没绑定时只留匿名桶；有网关时以网关为准', async t => {
  freeze(t);
  const at = startOfBucket(now);
  const usage = [bucket(at), tagged(at, AUTHOR, { input: 100 }), tagged(at, OTHER, { input: 50_000 })];
  const read = async (accord, { gateway = false } = {}) => {
    const host = fake({ state: mkdir(t), usage });
    host.gateway = gateway;
    host.accord = accord;
    activate(host.coda);
    await host.boot();
    const result = { input: host.summary(...win()).mine.input, curve: slotsTotal(host.usageRecords().find(spec => spec.kind === todayKind)), authors: [...new Set(host.usageRecords().map(spec => spec.author))] };
    deactivate();
    return result;
  };
  assert.deepEqual(await read({ spec: { author: AUTHOR } }), { input: 110, curve: 216, authors: [null] }, '机主 100 与匿名 10 都在，访客 OTHER 的 50000 不在；曲线同样；记录仍没有作者（没有好友网关）');
  assert.deepEqual(await read(undefined), { input: 10, curve: 116, authors: [null] }, '没有 Accord（not_found）：只留匿名桶');
  assert.deepEqual(await read(gone('forbidden')), { input: 10, curve: 116, authors: [null] }, 'Accord 读不到（forbidden）：只留匿名桶');
  assert.deepEqual(await read({ spec: { author: null } }), { input: 10, curve: 116, authors: [null] }, 'Accord 没绑定身份：只留匿名桶');
  assert.deepEqual(await read({ spec: { author: AUTHOR } }, { gateway: true }), { input: 110, curve: 216, authors: [AUTHOR] }, '有网关：网关的作者 AUTHOR，同样不含访客');
  assert.deepEqual(await read({ spec: { author: OTHER } }, { gateway: true }), { input: 110, curve: 216, authors: [AUTHOR] }, '有网关时以网关为准，不看 Accord 的作者');
});

test('没有好友网关：本机 Accord 的作者变了，去抖后重算本机用量，机主带 person 的桶随之算进来；作者没变、或有好友网关时不重算', async t => {
  freeze(t);
  const at = startOfBucket(now), usage = [bucket(at), tagged(at, AUTHOR, { input: 100 })];
  const host = fake({ state: mkdir(t), usage });
  host.gateway = false;
  activate(host.coda);
  await host.boot();
  assert.equal(host.accordWatches.length, 1);
  assert.equal(host.summary(...win()).mine.input, 10, '还没有机主身份：只有匿名桶');
  host.accord = { spec: { author: AUTHOR } };
  host.accordWatches[0]({ type: 'MODIFIED', id: 'local', entry: structuredClone(host.accord) });
  await host.debounced();
  assert.equal(host.summary(...win()).mine.input, 110, 'Accord 绑了身份：机主的桶算进来');
  delete held[MIRROR_DEBOUNCE_MS];
  const replaces = host.replaces;
  host.accordWatches[0]({ type: 'MODIFIED', id: 'local', entry: { spec: { author: AUTHOR }, status: { friends: [] } } });
  await host.debounced();
  assert.equal(host.replaces, replaces, '作者没变（好友或证书的变化）：不重算');
  host.accord = { spec: { author: null } };
  host.accordWatches[0]({ type: 'DELETED', id: 'local' });
  await host.debounced();
  assert.equal(host.summary(...win()).mine.input, 10, 'Accord 没了：回到只留匿名桶');
  deactivate();
  const withGateway = fake({ state: mkdir(t), usage });
  activate(withGateway.coda);
  await withGateway.boot();
  const before = withGateway.replaces;
  withGateway.accordWatches[0]({ type: 'MODIFIED', id: 'local', entry: { spec: { author: OTHER } } });
  await withGateway.debounced();
  assert.equal(withGateway.replaces, before, '有网关时用网关的作者，Accord 的变化不触发重算');
});

test('镜像：好友与自己别的设备的记录经网关按作者、按种类翻页读（沿 cursor），不发名片查询；本机自己的不镜像', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now);
  const curve = buildTodayBody([bucket(at, { agent: 'codex', model: 'gpt', input: 1000, output: 0, cacheRead: 0, cacheWrite: 0, turns: 4, reportedTurns: 4 })], { now });
  const host = fake({ state, usage: [bucket(at)], records: [
    ...['dev1', 'dev2', 'dev3'].map((dev, i) => ({ author: FRIEND, kind: todayKind, id: dev, version: i + 1, local: false, body: curve })),
    { author: AUTHOR, kind: dayKind, id: `tablet/${monthOf(at)}`, version: 1, local: false, body: buildArchiveBodies([bucket(at)])[monthOf(at)] },
  ] });
  host.friends = [{ node: 'n1', author: FRIEND, status: 'bound', note: '  备注 小明  ', profileName: '名片里的小明', title: '备注 小明' }];
  host.pageSize = 1;
  activate(host.coda);
  await host.boot();
  const sourceId = sourceIdOf(state);
  assert.deepEqual(host.mirrored().map(spec => [spec.author === FRIEND ? 'friend' : 'me', spec.kind, spec.id, spec.version]).sort(),
    [['friend', todayKind, 'dev1', 1], ['friend', todayKind, 'dev2', 2], ['friend', todayKind, 'dev3', 3], ['me', dayKind, `tablet/${monthOf(at)}`, 1]].sort());
  assert.ok(host.mirrored().every(spec => spec.record === 'mirror' && !spec.id.includes(sourceId)));
  const { mine, board } = host.summary(...win());
  assert.equal(mine.totalTokens, 116, '我：只有本机的用量记录');
  assert.equal(board.entries.find(entry => !entry.self).totalTokens, 3000, '三页都读到了');
  assert.equal(board.entries.find(entry => entry.self).totalTokens, 116 + 116, '本机 + 另一台');
  const usageQuery = host.calls.find(([kind, op]) => kind === 'coda/usage@1' && op === 'buckets');
  assert.ok(usageQuery);
  assert.ok(usageQuery[2].limit <= 500);
  const social = host.calls.filter(([kind]) => kind === SOCIAL);
  assert.deepEqual(social.find(([, op]) => op === 'friends')[2], { includePending: false });
  assert.ok(social.every(([, op, input]) => op !== 'records' || input.kind !== 'profile'), '不再查名片');
  const pages = social.filter(([, op, input]) => op === 'records' && input.kind === todayKind && input.author === FRIEND).map(([, , input]) => input);
  assert.deepEqual(pages.map(input => input.cursor), [undefined, '1', '2'], '沿 nextCursor 翻页');
  assert.ok(social.every(([, op, input]) => op !== 'records' || input.limit === 200));
  for (const kind of [dayKind, todayKind]) assert.ok(social.some(([, , input]) => input.kind === kind && input.author === FRIEND), kind);
  assert.ok(social.some(([, , input]) => input.kind === dayKind && input.author === AUTHOR), '自己的也读');
});

test('镜像：好友网关有变化时（去抖后）重算；订阅时先给的现有记录不触发；没有网关就清空', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now);
  const host = fake({ state, usage: [bucket(at)], records: [{ author: FRIEND, kind: todayKind, id: 'phone', version: 1, local: false, body: buildTodayBody([bucket(at)], { now }) }] });
  activate(host.coda);
  await host.boot();
  assert.equal(host.watches.length, 1, '订阅了好友网关');
  assert.equal(held[MIRROR_DEBOUNCE_MS], undefined, '订阅时先给的 ADDED 不触发重算');
  assert.equal(host.mirrored().length, 1);
  host.records.push({ author: FRIEND, kind: todayKind, id: 'laptop', version: 1, local: false, body: buildTodayBody([bucket(at)], { now }) });
  host.friends.push({ node: 'n2', author: OTHER, status: 'bound' });
  await host.friendsChanged();
  await host.friendsChanged();
  assert.equal(host.mirrored().length, 1, '去抖：还没到时候');
  await host.debounced();
  assert.deepEqual(host.mirrored().map(spec => spec.id).sort(), ['laptop', 'phone']);
  assert.deepEqual(host.state().friends, [FRIEND, OTHER]);
  host.gateway = false;
  await host.friendsChanged();
  await host.debounced();
  assert.deepEqual(host.mirrored(), []);
  assert.deepEqual(host.state().friends, []);
  assert.equal(host.state().syncState, 'no_gateway');
});

test('镜像：某个作者的某一种读失败，留着上一份；好友读失败，沿用上次的好友', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now);
  const host = fake({ state, usage: [bucket(at)], records: [{ author: FRIEND, kind: todayKind, id: 'phone', version: 1, local: false, body: buildTodayBody([bucket(at)], { now }) }] });
  activate(host.coda);
  await host.boot();
  host.recordsError = new Error('记录读不出');
  host.friendsError = new Error('好友读不出');
  await host.sync();
  assert.equal(host.mirrored().length, 1, '读失败不让镜像从目录里消失');
  assert.deepEqual(host.state().friends, [FRIEND]);
  assert.equal(host.usageRecords().length, 2, '本机用量照常');
  assert.equal(host.state().syncState, 'synced');
});

test('镜像：每条写进目录后不超过 64 KiB，超限的好友记录跳过，别的照写（replace 是全有或全无）', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now);
  const row = (n, i) => ({ a: `model-${i}-${'x'.repeat(100)}`, i: 'openai-responses', n: [n, 0, 0, 0, 1, 1] });
  const days = count => ({ v: 3, days: { '2026-03-01': { codex: Array.from({ length: count }, (_, i) => row(i + 1, i)) } } });
  const fits = days(380), huge = days(900);
  assert.ok(Buffer.byteLength(JSON.stringify(fits)) < 60 * 1024 && Buffer.byteLength(JSON.stringify(fits)) > 40 * 1024, '一条接近记录体预算的好友记录');
  assert.ok(Buffer.byteLength(JSON.stringify(huge)) > 64 * 1024);
  const host = fake({ state, usage: [bucket(at)], records: [
    { author: FRIEND, kind: dayKind, id: 'big/2026-03', version: 1, local: false, body: fits },
    { author: FRIEND, kind: dayKind, id: 'huge/2026-03', version: 1, local: false, body: huge },
    { author: FRIEND, kind: todayKind, id: 'phone', version: 1, local: false, body: buildTodayBody([bucket(at)], { now }) },
  ] });
  activate(host.coda);
  await host.boot();
  assert.deepEqual(host.mirrored().map(spec => spec.id).sort(), ['big/2026-03', 'phone']);
  assert.equal(host.replaces >= 1, true, '没有因为一条超限而整份写不进去');
});

test('本机曲线每分钟重算一次，只查最近 48 小时的桶；日归档不动', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now);
  const host = fake({ state, usage: [bucket(at)] });
  activate(host.coda);
  await host.boot();
  const archive = host.usageRecords().find(spec => spec.kind === dayKind);
  host.usage = [bucket(at, { input: 50 })];
  host.calls.length = 0;
  await host.curve();
  const queries = host.calls.filter(([kind, operation]) => kind === 'coda/usage@1' && operation === 'buckets');
  assert.ok(queries.length >= 1 && queries.every(([, , input]) => input.from >= now - 48 * 3_600_000 && input.to <= now + 1), '只查最近 48 小时');
  assert.equal(slotsTotal(host.usageRecords().find(spec => spec.kind === todayKind)), 156);
  assert.deepEqual(host.usageRecords().find(spec => spec.kind === dayKind), archive, '日归档要等 10 分钟的同步');
  await host.sync();
  assert.equal(host.usageRecords().find(spec => spec.kind === dayKind).body.days[new Date(at).toISOString().slice(0, 10)].claude.reduce((n, row) => n + row.n[0], 0), 50);
});

test('分享：以当前作者签名发布的记录只含它自己与无身份的行，别的 person 的行不进，记录里也没有服务引用', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now);
  const host = fake({ state, usage: [tagged(at, AUTHOR), tagged(at, ''), tagged(at, OTHER, { asked: 'secret-model', input: 50_000 })] });
  activate(host.coda);
  await openAndSync(host);
  const [day, today] = host.published;
  assert.deepEqual(day.body, buildArchiveBodies([tagged(at, AUTHOR), tagged(at, '')])[monthOf(at)]);
  assert.deepEqual(today.body, buildTodayBody([tagged(at, AUTHOR), tagged(at, '')], { now }));
  const text = JSON.stringify(host.published);
  assert.ok(!text.includes('secret-model') && !text.includes('11111111') && !text.includes('coda://'));
  assert.ok(text.includes('"i":"openai-responses"') && text.includes('"a":"gpt-5"'));
  assert.equal(day.body.days[new Date(at).toISOString().slice(0, 10)].claude[0].n[0], 2000);
});

// ——— 同型号映射：本机 Magpie 插件（magpie/models@1，可选）的 names，只套本机行 ———

const NAMES = { 'group/ds-flash': 'deepseek-v4.1-flash', 'opencode-go/deepseek-v4.1-flash': 'deepseek-v4.1-flash' };
const viaMagpie = (at, asked, over = {}) => tagged(at, AUTHOR, { asked, input: 100, ...over });
const modelsOf = list => list.models.map(m => [m.model, m.totalTokens, m.items.map(item => item.asked)]);

test('同型号映射：命中的本机行并入目标型号行，展开得到原请求项；有 served 的行不套；映射只读一次', async t => {
  freeze(t);
  const at = startOfBucket(now);
  const host = fake({ state: mkdir(t), usage: [viaMagpie(at, 'group/ds-flash'), viaMagpie(at, 'opencode-go/deepseek-v4.1-flash', { input: 30 }), viaMagpie(at, 'group/ds-flash', { served: 'real', input: 7 }),
    viaMagpie(at, 'unlisted/model', { input: 1 })] });
  host.sameNames = NAMES;
  activate(host.coda);
  await host.boot();
  assert.deepEqual(modelsOf(host.summary(...win()).mine), [['deepseek-v4.1-flash', 130, ['group/ds-flash', 'opencode-go/deepseek-v4.1-flash']], ['real', 7, ['group/ds-flash']], ['unlisted/model', 1, ['unlisted/model']]]);
  assert.equal(host.sameReads, 1, '一次取数读一次，不是每行一次');
});

test('同型号映射：服务不是本机 Magpie 插件提供的（别台的 Magpie、别的插件），asked 命中也不套，也不进发布的记录', async t => {
  freeze(t);
  const at = startOfBucket(now), foreign = 'coda://openai-responses/99999999-8888-7777-6666-555555555555';
  const host = fake({ state: mkdir(t), usage: [viaMagpie(at, 'group/ds-flash'), viaMagpie(at, 'group/ds-flash', { service: foreign, input: 30 })] });
  host.sameNames = NAMES;
  activate(host.coda);
  await openAndSync(host);
  assert.deepEqual(modelsOf(host.summary(...win()).mine), [['group/ds-flash', 30, ['group/ds-flash']], ['deepseek-v4.1-flash', 100, ['group/ds-flash']]].sort((a, b) => b[1] - a[1]));
  const rows = host.published[0].body.days[new Date(at).toISOString().slice(0, 10)].claude;
  assert.deepEqual(rows.map(row => [row.n[0], row.u ?? null]).sort(), [[100, 'deepseek-v4.1-flash'], [30, null]]);
  host.sameServices = [];
  await host.sync();
  assert.deepEqual(modelsOf(host.summary(...win()).mine), [['group/ds-flash', 130, ['group/ds-flash']]], '没有本机 Magpie 的服务：一个都不套');
});

test('服务写成新址的行：接口按映射的服务引用与空间模型服务目录确认，记录和旧址一样；目录只在有新址时读，读不到时不写接口也不漏 UUID', async t => {
  freeze(t);
  const at = startOfBucket(now), other = '99999999-8888-7777-6666-555555555555', modern = ref => ref.replace(/^coda:\/\/[a-z-]+\//, 'coda://coda.model/source/');
  const read = async (service, listPhysical) => {
    const usage = [viaMagpie(at, 'group/ds-flash'), viaMagpie(at, 'gpt-5', { service: `coda://anthropic-messages/${other}`, input: 30 })].map(row => ({ ...row, service: service(row.service) }));
    const host = fake({ state: mkdir(t), usage });
    host.sameNames = NAMES;
    let reads = 0;
    host.coda.modelServices = { listPhysical: async () => { reads += 1; return listPhysical(); } };
    activate(host.coda);
    await openAndSync(host);
    const rows = host.published[0].body.days[new Date(at).toISOString().slice(0, 10)].claude;
    deactivate();
    return { rows, reads };
  };
  const legacy = await read(ref => ref, () => []), listed = await read(modern, () => [{ kind: 'anthropic-messages', id: other }]);
  assert.equal(legacy.reads, 0);
  assert.ok(listed.reads > 0);
  assert.deepEqual(listed.rows, legacy.rows);
  assert.deepEqual(legacy.rows.map(row => row.i).sort(), ['anthropic-messages', 'openai-responses']);
  const failed = await read(modern, () => { throw new Error('读不到'); });
  assert.deepEqual(failed.rows.map(row => [row.a, row.i ?? null, row.u ?? null]).sort(), [['gpt-5', null, null], ['group/ds-flash', 'openai-responses', 'deepseek-v4.1-flash']]);
  assert.ok(!JSON.stringify(failed.rows).includes(other));
});

test('同型号映射：没装 Magpie 插件、映射为空、读映射失败，结果都和不映射相同；没有用得上的行时不去读', async t => {
  freeze(t);
  const at = startOfBucket(now), usage = [viaMagpie(at, 'group/ds-flash'), viaMagpie(at, 'opencode-go/deepseek-v4.1-flash', { input: 30 })];
  const read = async setup => {
    const host = fake({ state: mkdir(t), usage });
    setup(host);
    activate(host.coda);
    await host.boot();
    const mine = host.summary(...win()).mine;
    deactivate();
    return { mine, host };
  };
  const plain = (await read(() => {})).mine;
  assert.deepEqual(modelsOf(plain), [['group/ds-flash', 100, ['group/ds-flash']], ['opencode-go/deepseek-v4.1-flash', 30, ['opencode-go/deepseek-v4.1-flash']]]);
  for (const names of [{}, new Error('timeout'), { 'nothing/here': 'x' }]) {
    const { mine, host } = await read(h => { h.sameNames = names; });
    assert.deepEqual(mine, { ...plain, machines: mine.machines });
    assert.equal(host.sameReads, 1);
    assert.equal(host.state().error, null);
  }
  const host = fake({ state: mkdir(t), usage: [bucket(at), tagged(at, AUTHOR, { served: 'real' })] });
  host.sameNames = NAMES;
  activate(host.coda);
  await host.boot();
  assert.equal(host.sameReads, 0);
  assert.ok(!host.touched.has(SAME), '没有带服务又没有 served 的行，不去找 Magpie 插件');
});

const viaRouter = (at, asked, over = {}) => viaMagpie(at, asked, { service: 'coda://openai-completions/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', ...over });
const ROUTER_NAMES = { fast: 'deepseek-v4.1-flash', smart: 'claude-x' };

test('同型号映射：只装模型路由插件，它的组名行归并，Magpie 服务的行不动', async t => {
  freeze(t);
  const at = startOfBucket(now);
  const host = fake({ state: mkdir(t), usage: [viaRouter(at, 'fast'), viaRouter(at, 'smart', { input: 30 }), viaRouter(at, 'fast', { served: 'real', input: 7 }), viaRouter(at, 'unlisted', { input: 1 }), viaMagpie(at, 'fast', { input: 2 })] });
  host.routerNames = ROUTER_NAMES;
  activate(host.coda);
  await host.boot();
  assert.deepEqual(modelsOf(host.summary(...win()).mine), [['deepseek-v4.1-flash', 100, ['fast']], ['claude-x', 30, ['smart']], ['real', 7, ['fast']], ['fast', 2, ['fast']], ['unlisted', 1, ['unlisted']]]);
  assert.equal(host.routerReads, 1);
  assert.equal(host.sameReads, 0);
});

test('同型号映射：两个都装、asked 名相同但服务不同时各套各的，两路的 names 不串', async t => {
  freeze(t);
  const at = startOfBucket(now);
  const host = fake({ state: mkdir(t), usage: [viaMagpie(at, 'shared'), viaRouter(at, 'shared', { input: 30 }), viaMagpie(at, 'only-magpie', { input: 5 }), viaRouter(at, 'only-router', { input: 4 })] });
  host.sameNames = { shared: 'magpie-model', 'only-magpie': 'm-only' };
  host.routerNames = { shared: 'router-model', 'only-router': 'r-only' };
  activate(host.coda);
  await openAndSync(host);
  assert.deepEqual(modelsOf(host.summary(...win()).mine), [['magpie-model', 100, ['shared']], ['router-model', 30, ['shared']], ['m-only', 5, ['only-magpie']], ['r-only', 4, ['only-router']]]);
  assert.deepEqual([host.sameReads, host.routerReads], [1, 1]);
  const rows = host.published[0].body.days[new Date(at).toISOString().slice(0, 10)].claude;
  assert.deepEqual(rows.map(row => [row.a, row.i, row.u]).sort(), [['only-magpie', 'openai-responses', 'm-only'], ['only-router', 'openai-completions', 'r-only'], ['shared', 'openai-completions', 'router-model'], ['shared', 'openai-responses', 'magpie-model']]);
});

test('同型号映射：一路读失败不影响另一路；两路都没装就都不映射；同一个服务出现在两路时先套的（Magpie）生效', async t => {
  freeze(t);
  const at = startOfBucket(now), usage = [viaMagpie(at, 'shared'), viaRouter(at, 'shared', { input: 30 })];
  const read = async setup => {
    const host = fake({ state: mkdir(t), usage });
    setup(host);
    activate(host.coda);
    await host.boot();
    const mine = modelsOf(host.summary(...win()).mine);
    deactivate();
    return { mine, host };
  };
  const magpie = [['magpie-model', 100, ['shared']], ['shared', 30, ['shared']]], router = [['shared', 100, ['shared']], ['router-model', 30, ['shared']]];
  const bad = new Error('timeout');
  let one = await read(h => { h.sameNames = bad; h.routerNames = { shared: 'router-model' }; });
  assert.deepEqual(one.mine, [['shared', 100, ['shared']], ['router-model', 30, ['shared']]]);
  assert.deepEqual([one.host.sameReads, one.host.routerReads], [1, 1]);
  one = await read(h => { h.sameNames = { shared: 'magpie-model' }; h.routerNames = bad; });
  assert.deepEqual(one.mine, magpie);
  one = await read(h => { h.sameNames = { shared: 'magpie-model' }; });
  assert.deepEqual(one.mine, magpie);
  one = await read(h => { h.routerNames = { shared: 'router-model' }; });
  assert.deepEqual(one.mine, router);
  one = await read(() => {});
  assert.deepEqual(one.mine, [['shared', 130, ['shared', 'shared']]]);
  assert.ok(one.host.touched.has(SAME) && one.host.touched.has(ROUTER));
  one = await read(h => { h.sameNames = { shared: 'magpie-model' }; h.routerNames = { shared: 'router-model' }; h.routerServices = h.sameServices; });
  assert.deepEqual(one.mine, [['magpie-model', 100, ['shared']], ['shared', 30, ['shared']]], '重叠的服务：行已被 Magpie 套过，模型路由那路不再改');
});

test('同型号映射：发布的记录各行带归并名 u，asked 与接口种类照旧；没有归并的行不带；别台读到后直接用', async t => {
  freeze(t);
  const at = startOfBucket(now), state = mkdir(t);
  const host = fake({ state, usage: [viaMagpie(at, 'group/ds-flash'), viaMagpie(at, 'opencode-go/deepseek-v4.1-flash', { input: 30 }), viaMagpie(at, 'group/ds-flash', { served: 'real', input: 7 }), viaMagpie(at, 'plain', { input: 1 })] });
  host.sameNames = NAMES;
  activate(host.coda);
  await openAndSync(host);
  const [day, today] = host.published;
  for (const rows of [day.body.days[new Date(at).toISOString().slice(0, 10)].claude, today.body.slots[Math.floor(at / 1_800_000) * 1_800_000].claude]) {
    assert.deepEqual(rows.map(row => [row.a, row.s ?? null, row.u ?? null]).sort(), [['group/ds-flash', null, 'deepseek-v4.1-flash'], ['group/ds-flash', 'real', null], ['opencode-go/deepseek-v4.1-flash', null, 'deepseek-v4.1-flash'], ['plain', null, null]]);
  }
  assert.ok(!JSON.stringify(host.published).includes('coda://'));
  assert.deepEqual(host.usageRecords().map(spec => spec.body), [day.body, today.body], '本机用量记录的记录体就是发出去的那份');
  // 另一台读到这份记录：不装 Magpie 插件也直接用 u，并入同一个型号行，展开仍是原请求项。
  deactivate();
  const reader = fake({ state: mkdir(t), records: [{ author: AUTHOR, kind: dayKind, id: day.id, version: 1, local: false, body: day.body }, { author: AUTHOR, kind: todayKind, id: today.id, version: 1, local: false, body: today.body }] });
  activate(reader.coda);
  await reader.boot();
  const theirs = reader.summary(...win()).board.entries.find(entry => entry.self);
  assert.deepEqual(modelsOf(theirs), [['deepseek-v4.1-flash', 130, ['group/ds-flash', 'opencode-go/deepseek-v4.1-flash']], ['real', 7, ['group/ds-flash']], ['plain', 1, ['plain']]]);
  assert.equal(reader.sameReads, 0);
});

test('同型号映射：好友记录里的行用好友自己的归并名，不拿本机映射去套：同一个 asked 在好友那没有 u 就保持原名', async t => {
  freeze(t);
  const at = startOfBucket(now), day = new Date(at).toISOString().slice(0, 10), month = monthOf(at);
  const line = (extra, input) => ({ a: 'group/ds-flash', i: 'openai-responses', ...extra, n: [input, 0, 0, 0, 1, 1] });
  const record = (source, rows) => ({ author: FRIEND, kind: dayKind, id: `${source}/${month}`, version: 1, local: false, body: { v: 3, days: { [day]: { codex: rows } } } });
  const host = fake({ state: mkdir(t), usage: [viaMagpie(at, 'group/ds-flash')], records: [record('friend-a', [line({ u: 'their-ds' }, 10), line({}, 5)]), record('friend-b', [line({}, 3)])] });
  host.sameNames = NAMES;
  activate(host.coda);
  await host.boot();
  const { mine, board } = host.summary(...win());
  assert.deepEqual(modelsOf(mine), [['deepseek-v4.1-flash', 100, ['group/ds-flash']]]);
  assert.deepEqual(modelsOf(board.entries.find(entry => !entry.self)), [['group/ds-flash', 8, ['group/ds-flash']], ['their-ds', 10, ['group/ds-flash']]].sort((a, b) => b[1] - a[1]));
});

test('deactivate 后首跳和定时器不再运行', async t => {
  const state = mkdir(t);
  const host = fake({ state, usage: [bucket(startOfBucket(now))] });
  activate(host.coda);
  deactivate();
  await new Promise(r => setTimeout(r, 50));
  assert.equal(host.published.length, 0);
  assert.deepEqual(host.calls, []);
});

// 定时器和时钟都用假的，从 10:01 起；每次 tick 后等异步工作做完。
const timed = t => {
  const start = Date.UTC(2026, 10, 20, 10, 1);
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: start });
  t.after(() => mock.timers.reset());
  return { start, drain: async () => { for (let i = 0; i < 40; i++) await new Promise(r => setImmediate(r)); } };
};

test('默认开启分享：首跳 5 秒后发布，之后每 10 分钟查一次；内容没变没有新写入，跨过 30 分钟边界曲线才有新写入', async t => {
  const state = mkdir(t), { start, drain } = timed(t), at = Date.UTC(2026, 10, 20, 10, 0);
  const host = fake({ state, usage: [bucket(at)] });
  activate(host.coda);
  await drain();
  assert.equal(host.published.length, 0, '首跳之前什么都没发生');
  mock.timers.tick(5_000);
  await drain();
  assert.deepEqual(kindsOf(host.published), [dayKind, todayKind]);
  const queries = host.calls.length;
  mock.timers.tick(10 * 60_000);          // 10:11
  await drain();
  assert.ok(host.calls.length > queries, '定时器又查了一次用量');
  assert.equal(host.published.length, 2, '内容没变，网关不重发');
  host.usage = [bucket(at, { output: 6 })];
  mock.timers.tick(10 * 60_000);          // 10:21
  await drain();
  assert.deepEqual(kindsOf(host.published.slice(2)), [dayKind, todayKind]);
  mock.timers.tick(10 * 60_000);          // 10:31：当前槽从 10:00 换到 10:30，曲线窗口滚动，月块没变
  await drain();
  assert.deepEqual(kindsOf(host.published.slice(4)), [todayKind]);
  assert.equal(host.published[4].body.windowEnd - host.published[3].body.windowEnd, 1_800_000);
  assert.ok(start < Date.now());
});

test('定时同步让状态变了（证书过期、续签），状态记录跟着变，不用等页面来问', async t => {
  const state = mkdir(t), { drain } = timed(t);
  const host = fake({ state, usage: [bucket(Date.UTC(2026, 10, 20, 10, 0))] });
  activate(host.coda);
  mock.timers.tick(5_000);
  await drain();
  assert.equal(host.state().syncState, 'synced');
  host.usage = [bucket(Date.UTC(2026, 10, 20, 10, 0), { output: 6 })];
  host.certState = 'needs_cert';
  mock.timers.tick(10 * 60_000);
  await drain();
  assert.equal(host.state().syncState, 'needs_cert');
  host.certState = 'active';
  mock.timers.tick(10 * 60_000);
  await drain();
  assert.equal(host.state().syncState, 'synced');
  assert.ok(host.state().lastSyncAt > 0);
});

test('已发布索引的键带作者：24 小时证书换了根作者，新作者的记录会全量重发', async t => {
  freeze(t);
  const state = mkdir(t), other = `ed25519:${'c'.repeat(64)}`;
  const host = fake({ state, usage: [bucket(startOfBucket(now))] });
  activate(host.coda);
  const page = await openAndSync(host);
  assert.equal(host.published.length, 2);
  page.tell({ type: 'sync' });
  await host.settle();
  assert.equal(host.published.length, 2, '同一作者没变没有新写入');
  host.author = other;
  page.tell({ type: 'sync' });
  await host.settle();
  assert.equal(host.published.length, 4, '换了作者，同样的内容也要重发');
  const keys = Object.keys(indexOf(state));
  assert.deepEqual(keys.map(key => key.slice(0, AUTHOR.length)).sort(), [AUTHOR, AUTHOR, other, other]);
});

test('状态记录的 syncState：已同步后网关消失、切换作者、证书过期，都如实跟着变；换了作者要重新同步一次才算 synced', async t => {
  freeze(t);
  const state = mkdir(t), other = `ed25519:${'c'.repeat(64)}`;
  const host = fake({ state, usage: [bucket(startOfBucket(now))] });
  activate(host.coda);
  const seen = () => [host.state().syncState, host.state().author];
  const reread = async () => { await host.friendsChanged(); await host.debounced(); };
  await host.boot();
  assert.deepEqual(seen(), ['synced', AUTHOR]);
  host.gateway = false;
  await host.sync();
  assert.deepEqual(seen(), ['no_gateway', null]);
  host.gateway = true;
  await reread();
  assert.deepEqual(seen(), ['pending', AUTHOR], '网关回来，要重新发布一次才算同步');
  await host.sync();
  assert.deepEqual(seen(), ['synced', AUTHOR]);
  host.author = other;
  await reread();
  assert.deepEqual(seen(), ['pending', other], '切了作者：不沿用旧作者的 synced');
  await host.sync();
  assert.deepEqual(seen(), ['synced', other]);
  // 证书过期：这一轮没发布成功就不是 synced，续签后才回来。
  host.certState = 'needs_cert';
  host.usage = [bucket(startOfBucket(now), { input: 99 })];
  await host.sync();
  assert.equal(host.state().syncState, 'needs_cert');
  host.certState = 'active';
  await host.sync();
  assert.equal(host.state().syncState, 'synced');
});

test('作者 A → B → A：中间没同步过就不恢复旧的 synced', async t => {
  freeze(t);
  const state = mkdir(t), other = `ed25519:${'c'.repeat(64)}`;
  const host = fake({ state, usage: [bucket(startOfBucket(now))] });
  activate(host.coda);
  const reread = async () => { await host.friendsChanged(); await host.debounced(); return host.state().syncState; };
  await host.boot();
  assert.equal(host.state().syncState, 'synced');
  host.author = other;
  assert.equal(await reread(), 'pending');
  host.author = AUTHOR;
  assert.equal(await reread(), 'pending', '回到 A 也要重新同步一次');
  await host.sync();
  assert.equal(host.state().syncState, 'synced');
});

// ——— 对 coda/accord@1 只读 spec.author ———

test('对 coda/accord@1 只读它的记录（get 与 watch）：整套发布、榜单流程不 query、不 call、不 list 它；清单只在 optionalUses 里要 read 与开好友流的 friend-streams', async t => {
  freeze(t);
  const state = mkdir(t), host = fake({ state, usage: [bucket(startOfBucket(now))] });
  host.machine = 'machine-1';
  host.executions = [];
  activate(host.coda);
  await openAndSync(host);
  await host.friendsChanged();
  await host.debounced();
  assert.deepEqual([...host.touched].sort(), ['coda/accord@1', 'coda/machine@1', 'coda/plugin@1', 'coda/usage@1', LENDING, SOCIAL]);
  assert.ok(host.calls.every(([kind]) => kind !== 'coda/accord@1'), '没有 query 过 Accord');
  assert.equal(host.accordWatches.length, 1, '启动后听着本机 Accord 的变化');
  deactivate();
  assert.equal(host.accordWatches.length, 0, 'deactivate 后订阅撤掉');
  const dir = new URL('../../../plugins/token-board/', import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL('package.json', dir), 'utf8'));
  assert.deepEqual(manifest.uses, { 'coda/usage@1': ['read'], 'coda/machine@1': ['read'], [USAGE_PROTOCOL]: ['read'] });
  assert.deepEqual(manifest.optionalUses, { [SOCIAL]: ['read', 'publish'], [LENDING]: ['read'], 'coda/accord@1': ['read', 'friend-streams'], 'coda/usage@1': ['executions'], 'coda/plugin@1': ['read'], [SAME]: ['read'], [ROUTER]: ['read'] });
  assert.equal(manifest.extensionDependencies, undefined);
  assert.ok(!readFileSync(new URL('view/app.mjs', dir), 'utf8').includes('coda/accord@1'), '页面不碰 Accord');
});

// ——— 统一汇总、部分撤回、作者切换、真网关集成 ———

test('统一汇总：旧块 / legacy 的撤回返回 queued、needs_cert 时整体不是 synced、不刷新 lastSyncAt，提示说明排队；确认完成后才 synced', async t => {
  const state = mkdir(t), at = Date.UTC(2026, 10, 20, 10, 5), old = '11111111-2222-3333-4444-555555555555';
  mock.timers.enable({ apis: ['Date'], now: at });
  t.after(() => mock.timers.reset());
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, 'source.json'), JSON.stringify({ source: 'machine', sourceId: 'machine-1', legacy: [old] }));
  // 本机上一轮记着一个整月块；这一轮月块拆成半月，整月块是要撤的旧块。
  writeFileSync(join(state, 'published.json'), JSON.stringify({ [`${AUTHOR}:${dayKind}:machine-1/2026-11`]: true }));
  const big = [];
  for (let d = 1; d <= 20; d++) for (let m = 0; m < 50; m++) big.push(bucket(Date.UTC(2026, 10, d, 1), { model: `model-${m}-${'x'.repeat(30)}` }));
  const host = fake({ state, usage: big });
  activate(host.coda);
  let first = true;
  const sync = async () => { mock.timers.tick(60_000); if (first) { first = false; await host.boot(); } else await host.sync(); return host.status(); };
  for (const retractState of ['queued', 'needs_cert']) {
    host.retractState = retractState;
    const status = await sync();
    assert.equal(status.syncState, retractState, '旧块没撤成，不报 synced');
    assert.equal(status.lastSyncAt, null);
    assert.ok(Object.keys(indexOf(state)).some(key => key.endsWith('machine-1/2026-11')), '旧块的键留着');
  }
  host.retractState = null;
  let status = await sync();
  assert.equal(status.syncState, 'synced');
  const doneAt = status.lastSyncAt;
  assert.ok(doneAt > 0);
  // legacy 旧 UUID 的撤回没确认完成：同样不报 synced，不刷新 lastSyncAt。
  writeFileSync(join(state, 'source.json'), JSON.stringify({ source: 'machine', sourceId: 'machine-1', legacy: [old] }));
  deactivate();
  const second = fake({ state, usage: big, records: [{ author: AUTHOR, kind: todayKind, id: old, version: 1, local: true, body: buildTodayBody(big, { now: at }) }] });
  second.retractState = 'queued';
  activate(second.coda);
  mock.timers.tick(60_000);
  await second.boot();
  assert.equal(second.status().syncState, 'queued');
  assert.equal(second.status().lastSyncAt, null, '新实例还没同步成功过');
  second.retractState = null;
  mock.timers.tick(60_000);
  await second.sync();
  assert.equal(second.status().syncState, 'synced');
  assert.ok(second.status().lastSyncAt > 0);
});

test('统一汇总：发布返回 queued 时 lastSyncAt 不被刷新', async t => {
  freeze(t);
  const state = mkdir(t), host = fake({ state, usage: [bucket(startOfBucket(now))] });
  activate(host.coda);
  const page = await openAndSync(host);
  const first = page.last('status').lastSyncAt;
  assert.ok(first > 0);
  mock.timers.tick(60_000);
  host.publishStates = { [todayKind]: 'queued' };
  host.usage = [bucket(startOfBucket(now), { input: 99 })];
  page.tell({ type: 'sync' });
  await host.settle();
  assert.equal(page.last('status').syncState, 'queued');
  assert.equal(page.last('status').lastSyncAt, first);
});

test('部分撤回（旧来源清理）：两条目标，一条 retracted、另一条 needs_cert / error，本机索引两条键都保留；全部完成后才清', async t => {
  freeze(t);
  for (const bad of ['needs_cert', 'error']) {
    const state = mkdir(t), month = monthOf(now);
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'source.json'), JSON.stringify({ source: 'machine', sourceId: 'machine-2', legacy: ['machine-1'] }));
    const keys = [`${AUTHOR}:${dayKind}:machine-1/${month}`, `${AUTHOR}:${todayKind}:machine-1`];
    writeFileSync(join(state, 'published.json'), JSON.stringify(Object.fromEntries(keys.map(key => [key, true]))));
    const host = fake({ state, usage: [bucket(startOfBucket(now))] });
    host.retractStates = { 'machine-1': bad };
    activate(host.coda);
    await host.boot();
    assert.deepEqual(retracts(host).sort(), [[dayKind, `machine-1/${month}`], [todayKind, 'machine-1']].sort());
    assert.ok(keys.every(key => key in indexOf(state)), `${bad}：已撤成的那条也不提前从索引删`);
    host.retractStates = {};
    await host.sync();
    assert.ok(keys.every(key => !(key in indexOf(state))), '全部完成后才清');
    deactivate();
  }
});

test('作者切换：列表读到 A、发布时网关以 B 签名：记录登记在 B 名下，不以 A 清理旧块和 legacy，也不把 A 记为 synced', async t => {
  freeze(t);
  const state = mkdir(t), other = `ed25519:${'c'.repeat(64)}`, old = '11111111-2222-3333-4444-555555555555', month = monthOf(now);
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, 'source.json'), JSON.stringify({ source: 'machine', sourceId: 'machine-1', legacy: [old] }));
  writeFileSync(join(state, 'published.json'), JSON.stringify({ [`${AUTHOR}:${dayKind}:machine-1/${month}-1`]: true, [`${AUTHOR}:${todayKind}:${old}`]: true }));
  const host = fake({ state, usage: [bucket(startOfBucket(now))] });
  host.signedAs = other;
  activate(host.coda);
  const page = await openAndSync(host);
  assert.equal(host.retractCalls.length, 0, '没有基于旧作者的清理');
  const keys = Object.keys(indexOf(state));
  assert.ok(keys.includes(`${other}:${dayKind}:machine-1/${month}`) && keys.includes(`${other}:${todayKind}:machine-1`), '登记在 B 名下');
  assert.ok(!keys.includes(`${AUTHOR}:${dayKind}:machine-1/${month}`) && !keys.includes(`${AUTHOR}:${todayKind}:machine-1`), '没有登记在 A 名下');
  assert.notEqual(page.last('status').syncState, 'synced');
  assert.equal(page.last('status').lastSyncAt, null);
  host.author = other;
  host.signedAs = null;
  await host.friendsChanged();
  await host.debounced();
  assert.equal(page.last('status').syncState, 'pending', '新作者要重新同步一次才算 synced');
});

test('集成（真 gateway.mjs）：无身份同步 → 网关替本机排着待发项 → 恢复身份并冲洗：待发清空，Accord 收到这两次发布', async t => {
  freeze(t);
  const state = mkdir(t), gwDir = mkdtempSync(join(tmpdir(), 'token-board-gw-'));
  t.after(() => rmSync(gwDir, { recursive: true, force: true }));
  const accord = { author: null, publishes: [] };
  const accordEntry = () => ({ spec: { author: accord.author }, status: { friends: [], certificate: accord.author ? { active: true, until: now + 86_400_000 } : null } });
  const handlers = {};
  let status = null, onChange = null;
  const gatewayCoda = {
    get: async () => accordEntry(),
    call: async (ref, operation, input) => { assert.equal(operation, 'publish'); accord.publishes.push(structuredClone(input)); return { author: accord.author, version: accord.publishes.length }; },
    query: async () => ({ records: [], truncated: false }),
    put: async (ref, value) => { status = value.status; },
    handle: (kind, name, fn) => { handlers[name] = fn; return { dispose() {} }; },
    stream: async () => ({ dispose() {} }),
    watch: async (kind, fn) => { onChange = fn; return { dispose() {} }; },
  };
  const gateway = createGateway(gatewayCoda, gwDir);
  t.after(() => gateway.stop());
  await gateway.start();
  const host = fake({ state, usage: [bucket(startOfBucket(now))] });
  const base = { list: host.coda.list, query: host.coda.query };
  host.coda.list = (kind, filter) => (kind === SOCIAL ? Promise.resolve([{ id: 'local', status }]) : base.list(kind, filter));
  host.coda.query = (ref, operation, input) => (ref.kind === SOCIAL ? handlers[operation](input) : base.query(ref, operation, input));
  host.coda.call = (ref, operation, input) => handlers[operation](input);
  activate(host.coda);
  const page = await openAndSync(host);
  assert.equal(page.last('status').syncState, 'no_identity');
  assert.equal((await handlers.outbox({})).pendingCount, 2, '无身份：两条交给网关排队');
  assert.equal(accord.publishes.length, 0);

  assert.equal(page.last('status').lastError, null);

  accord.author = AUTHOR;
  onChange({ type: 'MODIFIED', entry: accordEntry() });
  for (let i = 0; i < 400 && (await handlers.outbox({})).pendingCount > 0; i++) await new Promise(resolve => realSetTimeout(resolve, 5));   // 网关自己的冲洗不在假宿主的计数里：轮询到它做完
  assert.equal((await handlers.outbox({})).pendingCount, 0, '恢复身份后冲洗完');
  assert.deepEqual(accord.publishes.map(one => one.kind).sort(), [dayKind, todayKind], 'Accord 收到月块日归档与曲线各一次');
});

// ——— 读失败不拿空集合覆盖目录里的上一份 ———

// 先跑一轮，得到目录里留着的记录（本机用量、状态、镜像），再停掉当作重启。
async function previousRun(t, { usage = [bucket(startOfBucket(now))] } = {}) {
  const state = mkdir(t), records = [{ author: FRIEND, kind: todayKind, id: 'phone', version: 4, local: false, body: buildTodayBody([bucket(startOfBucket(now))], { now }) }];
  const first = fake({ state, usage, records });
  activate(first.coda);
  await first.boot();
  const previous = first.written;
  assert.equal(first.mirrored().length, 1);
  deactivate();
  return { state, records, previous };
}
const failUsage = host => { const base = host.coda.query; host.coda.query = async (ref, ...rest) => { if (ref.kind === 'coda/usage@1' && host.usageFails) throw new Error('boom'); return base(ref, ...rest); }; };

test('重启后首次读用量失败：目录里旧的本机用量记录留着，镜像与好友照常；下一次成功后正常替换', async t => {
  freeze(t);
  const { state, records, previous } = await previousRun(t);
  const host = fake({ state, records, previous, usage: [bucket(startOfBucket(now), { input: 77 })] });
  host.usageFails = true;
  failUsage(host);
  activate(host.coda);
  await host.boot();
  assert.deepEqual(host.usageRecords(), previous.map(item => item.spec).filter(spec => spec.record === 'usage'), '没有拿空集合覆盖');
  assert.equal(host.mirrored().length, 1);
  assert.equal(host.state().syncState, 'error');
  host.usageFails = false;
  await host.sync();
  assert.notDeepEqual(host.usageRecords(), previous.map(item => item.spec).filter(spec => spec.record === 'usage'));
  assert.equal(host.summary(...win()).mine.input, 77, '成功的这次换成新的');
  assert.equal(host.state().syncState, 'synced');
});

test('重启后曲线这一分钟读用量失败：留着旧曲线，日归档也不动', async t => {
  freeze(t);
  const { state, records, previous } = await previousRun(t);
  const host = fake({ state, records, previous, usage: [bucket(startOfBucket(now), { input: 77 })] });
  host.usageFails = true;
  failUsage(host);
  activate(host.coda);
  await host.boot();
  await host.curve();
  assert.deepEqual(host.usageRecords(), previous.map(item => item.spec).filter(spec => spec.record === 'usage'));
  host.usageFails = false;
  await host.curve();
  assert.equal(slotsTotal(host.usageRecords().find(spec => spec.kind === todayKind)), 183);
});

test('重启后首次读好友失败（friends 与 records 查询都抛错）：旧镜像和好友列表留着；下一次成功后正常替换', async t => {
  freeze(t);
  const { state, records, previous } = await previousRun(t);
  const host = fake({ state, records, previous, usage: [bucket(startOfBucket(now))] });
  host.friendsError = new Error('好友读不出');
  host.recordsError = new Error('记录读不出');
  activate(host.coda);
  await host.boot();
  assert.deepEqual(host.mirrored(), previous.map(item => item.spec).filter(spec => spec.record === 'mirror'));
  assert.deepEqual(host.state().friends, [FRIEND]);
  host.friendsError = null;
  host.recordsError = null;
  records.length = 0;
  host.friends = [{ node: 'n2', author: OTHER, status: 'bound' }];
  await host.sync();
  assert.deepEqual(host.mirrored(), [], '成功读到的换成新的：好友那边已经没有记录了');
  assert.deepEqual(host.state().friends, [OTHER]);
});

test('重启后好友插件还没就绪（service_unavailable）：旧镜像和好友列表留着；只有确认没有好友网关（not_found、forbidden）才清掉', async t => {
  freeze(t);
  const { state, records, previous } = await previousRun(t);
  const host = fake({ state, records, previous, usage: [bucket(startOfBucket(now))] });
  host.listError = gone('service_unavailable');
  activate(host.coda);
  await host.boot();
  assert.deepEqual(host.mirrored(), previous.map(item => item.spec).filter(spec => spec.record === 'mirror'));
  assert.deepEqual(host.state().friends, [FRIEND]);
  assert.equal(host.state().syncState, 'no_gateway');
  await host.friendsChanged();
  await host.debounced();
  assert.equal(host.mirrored().length, 1, '好友变动重算时也一样');
  host.listError = null;
  await host.sync();
  assert.equal(host.mirrored().length, 1);
  assert.equal(host.state().syncState, 'synced');
  for (const code of ['not_found', 'forbidden']) {
    host.listError = gone(code);
    await host.sync();
    assert.deepEqual(host.mirrored(), [], code);
    assert.deepEqual(host.state().friends, [], code);
    host.listError = null;
    await host.sync();
    assert.equal(host.mirrored().length, 1, '回来后重新读到');
  }
});

// ——— 价目表与价格记录（fetch 由 fake 注入，不访问真实网络） ———

const pricesOf = host => host.written.find(item => item.key === 'prices')?.spec;
const BUILTIN = JSON.parse(readFileSync(new URL('../../../plugins/token-board/lib/prices-builtin.json', import.meta.url), 'utf8'));
const cacheAt = (state, fetchedAt, table, extra = { rules: PRICE_RULES }) => writeFileSync(join(state, 'prices.json'), JSON.stringify({ ...extra, fetchedAt, table }));
const named = (at, model) => bucket(at, { model });

test('价目表：启动后拉一次（带 60 秒超时），官方价加转售商兜底价缓存进状态目录；价格记录只含榜单上出现过且查得到价的型号', async t => {
  freeze(t);
  const timeout = mock.method(AbortSignal, 'timeout');
  t.after(() => timeout.mock.restore());
  const state = mkdir(t), at = startOfBucket(now);
  const friend = [{ author: FRIEND, kind: todayKind, id: 'phone', version: 4, local: false, body: buildTodayBody([named(at, 'gpt-6.2-sol-20261015'), named(at, 'xai/grok-4.7'), named(at, 'unknown-x')], { now }) }];
  const host = fake({ state, records: friend, usage: [named(at, 'claude-opus-5-5'), named(at, 'group/ds-flash'), named(at, 'deepseek-v4.1-flash')] });
  host.litellm = LITELLM;
  activate(host.coda);
  assert.equal(host.fetches.length, 0, 'activate 里不联网');
  await host.boot();
  assert.equal(host.fetches.length, 1);
  assert.equal(host.fetches[0].url, PRICE_URL);
  assert.ok(host.fetches[0].options.signal instanceof AbortSignal);
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments[0]), [PRICE_TIMEOUT_MS, PRICE_TIMEOUT_MS]);
  assert.equal(PRICE_TIMEOUT_MS, 60_000);
  assert.deepEqual(JSON.parse(readFileSync(join(state, 'prices.json'), 'utf8')), { attemptedAt: now, attemptedRules: PRICE_RULES, rules: PRICE_RULES, fetchedAt: now, table: priceTable(LITELLM) });
  // 键是榜单上的型号名（带日期后缀、前缀的照原样）；只有转售商报价的取中位数兜底；查不到价的（组名、没见过的）不放；每条合协议（fake 的 replace 校验）。
  assert.deepEqual(pricesOf(host), { record: 'prices', source: 'litellm', fetchedAt: now, normalized: true,
    models: { 'claude-opus-5-5': [4, 20, 0.2, 5], 'deepseek-v4.1-flash': [0.1, 0.2, 0, 0], 'gpt-6.2-sol-20261015': [2, 10, 0.1, 2.5], 'xai/grok-4.7': [2, 6, 0.5, 0] } });
  assert.equal(resolvePrice('xai/grok-4.7', officialTable(LITELLM)).join('/'), '2/6/0.5/0');
});

test('价目表：重启先用状态目录里的缓存，不到 24 小时不重拉；超过 24 小时才重拉', async t => {
  freeze(t);
  const at = startOfBucket(now);
  for (const [age, fetched, price, fetchedAt] of [[23 * 3_600_000, 0, [1, 2, 3, 4], now - 23 * 3_600_000], [25 * 3_600_000, 1, [4, 20, 0.2, 5], now]]) {
    const state = mkdir(t);
    cacheAt(state, now - age, { 'claude-opus-5-5': [1, 2, 3, 4] });
    const host = fake({ state, usage: [named(at, 'claude-opus-5-5')] });
    host.litellm = LITELLM;
    activate(host.coda);
    await host.boot();
    assert.equal(host.fetches.length, fetched, `缓存 ${age / 3_600_000} 小时`);
    assert.deepEqual(pricesOf(host), { record: 'prices', source: 'litellm', fetchedAt, normalized: true, models: { 'claude-opus-5-5': price } });
    deactivate();
  }
});

test('价目表：拉取失败（断网、HTTP 错误、没有可用条目）不报错、沿用上一份缓存；24 小时内不再请求，满 24 小时才再试', async t => {
  freeze(t);
  const at = startOfBucket(now), old = now - 30 * 3_600_000;
  for (const failure of [new Error('offline'), { status: 503 }, {}, { prices: 'not a table' }]) {
    mock.timers.reset();
    freeze(t);
    const state = mkdir(t);
    cacheAt(state, old, { 'claude-opus-5-5': [1, 2, 3, 4] });
    const host = fake({ state, usage: [named(at, 'claude-opus-5-5')] });
    host.litellm = failure;
    activate(host.coda);
    await host.boot();
    assert.equal(host.fetches.length, 1);
    assert.deepEqual(pricesOf(host), { record: 'prices', source: 'litellm', fetchedAt: old, normalized: true, models: { 'claude-opus-5-5': [1, 2, 3, 4] } });
    assert.deepEqual(JSON.parse(readFileSync(join(state, 'prices.json'), 'utf8')), { attemptedAt: now, attemptedRules: PRICE_RULES, rules: PRICE_RULES, fetchedAt: old, table: { 'claude-opus-5-5': [1, 2, 3, 4] } }, '缓存原样留着，记下这次尝试');
    host.litellm = LITELLM;
    mock.timers.tick(23 * 3_600_000);
    await host.sync();
    assert.equal(host.fetches.length, 1, '24 小时内不再请求');
    mock.timers.tick(3_600_000);
    await host.sync();
    assert.equal(host.fetches.length, 2, '满 24 小时再请求');
    assert.deepEqual(pricesOf(host), { record: 'prices', source: 'litellm', fetchedAt: now + 24 * 3_600_000, normalized: true, models: { 'claude-opus-5-5': [4, 20, 0.2, 5] } });
    deactivate();
  }
});

test('价目表：旧规则筛出的缓存（0.10.0 没有转售商兜底价、没写 rules）不到 24 小时也在启动时重拉；拉成功才换成新规则的表', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now), earlier = now - 2 * 3_600_000;
  cacheAt(state, earlier, officialTable(LITELLM), { attemptedAt: earlier });
  const host = fake({ state, usage: [named(at, 'deepseek-v4.1-flash')] });
  host.litellm = LITELLM;
  activate(host.coda);
  await host.boot();
  assert.equal(host.fetches.length, 1, '旧规则的缓存不认上次尝试，重拉');
  assert.deepEqual(pricesOf(host), { record: 'prices', source: 'litellm', fetchedAt: now, normalized: true, models: { 'deepseek-v4.1-flash': [0.1, 0.2, 0, 0] } });
  assert.equal(JSON.parse(readFileSync(join(state, 'prices.json'), 'utf8')).rules, PRICE_RULES);
  deactivate();
});

test('价目表：升级后首次重拉失败，旧规则的缓存照用、原样留着（连同它没有 rules）；按新规则试过之后重启也一天最多拉一次，到期再拉成功才换掉', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now), earlier = now - 2 * 3_600_000;
  const old = { 'claude-opus-5-5': [1, 2, 3, 4] };
  cacheAt(state, earlier, old, { attemptedAt: earlier });
  const first = fake({ state, usage: [named(at, 'claude-opus-5-5'), named(at, 'deepseek-v4.1-flash')] });
  first.litellm = new Error('offline');
  activate(first.coda);
  await first.boot();
  assert.equal(first.fetches.length, 1, '刚升级：还没按新规则试过，启动即拉');
  assert.deepEqual(pricesOf(first), { record: 'prices', source: 'litellm', fetchedAt: earlier, normalized: true, models: { 'claude-opus-5-5': [1, 2, 3, 4] } }, '旧表里有价的照样计价');
  assert.deepEqual(JSON.parse(readFileSync(join(state, 'prices.json'), 'utf8')), { attemptedAt: now, attemptedRules: PRICE_RULES, fetchedAt: earlier, table: old }, '旧表和它的规则版本都没被覆盖，记下按新规则的这次尝试');
  deactivate();
  const second = fake({ state, usage: [named(at, 'claude-opus-5-5'), named(at, 'deepseek-v4.1-flash')] });
  second.litellm = LITELLM;
  activate(second.coda);
  await second.boot();
  assert.equal(second.fetches.length, 0, '按新规则试过，24 小时内重启不再请求');
  assert.deepEqual(pricesOf(second).models, { 'claude-opus-5-5': [1, 2, 3, 4] });
  mock.timers.tick(24 * 3_600_000);
  await second.sync();
  assert.equal(second.fetches.length, 1, '满 24 小时再拉');
  assert.deepEqual(pricesOf(second), { record: 'prices', source: 'litellm', fetchedAt: now + 24 * 3_600_000, normalized: true, models: { 'claude-opus-5-5': [4, 20, 0.2, 5], 'deepseek-v4.1-flash': [0.1, 0.2, 0, 0] } });
  assert.equal(JSON.parse(readFileSync(join(state, 'prices.json'), 'utf8')).rules, PRICE_RULES);
  deactivate();
});

test('价目表：重启后上次尝试的时刻还在：失败过的不到 24 小时不再请求', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now);
  const first = fake({ state, usage: [named(at, 'claude-haiku-4-5')] });
  first.litellm = new Error('offline');
  activate(first.coda);
  await first.boot();
  assert.equal(first.fetches.length, 1);
  deactivate();
  const second = fake({ state, usage: [named(at, 'claude-haiku-4-5')] });
  second.litellm = LITELLM;
  activate(second.coda);
  await second.boot();
  assert.equal(second.fetches.length, 0, '用的是内置价格，也不再请求');
  assert.equal(pricesOf(second).source, 'builtin');
  deactivate();
});

test('价目表：拉不到、本地也没有缓存（含没有状态目录）时用内置快照，来源 builtin、没有拉取时刻；之后拉到了换成 litellm', async t => {
  freeze(t);
  const at = startOfBucket(now);
  for (const state of [mkdir(t), undefined]) {
    mock.timers.reset();
    freeze(t);
    const host = fake({ state, usage: [named(at, 'claude-haiku-4-5'), named(at, 'group/ds-flash')] });
    activate(host.coda);
    await host.boot();
    assert.equal(host.fetches.length, 1);
    assert.deepEqual(pricesOf(host), { record: 'prices', source: 'builtin', fetchedAt: null, normalized: true, models: { 'claude-haiku-4-5': BUILTIN['claude-haiku-4-5'] } });
    if (state) assert.deepEqual(JSON.parse(readFileSync(join(state, 'prices.json'), 'utf8')), { attemptedAt: now, attemptedRules: PRICE_RULES }, '只记下这次尝试，没有缓存');
    mock.timers.tick(24 * 3_600_000);
    host.litellm = { 'claude-haiku-4-5': { litellm_provider: 'anthropic', input_cost_per_token: 2e-6, output_cost_per_token: 3e-6 } };
    await host.sync();
    assert.deepEqual(pricesOf(host), { record: 'prices', source: 'litellm', fetchedAt: now + 24 * 3_600_000, normalized: true, models: { 'claude-haiku-4-5': [2, 3, 0, 0] } });
    deactivate();
  }
});

test('价格记录：型号名集合变了立刻重算（不等第二天、不重拉），内容没变就和上次一样', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now);
  const host = fake({ state, usage: [named(at, 'claude-opus-5-5')] });
  host.litellm = LITELLM;
  activate(host.coda);
  await host.boot();
  const before = structuredClone(pricesOf(host));
  assert.deepEqual(Object.keys(before.models), ['claude-opus-5-5']);
  await host.curve();
  await host.sync();
  assert.deepEqual(pricesOf(host), before, '内容没变');
  host.usage = [named(at, 'claude-opus-5-5'), named(at, 'xai/grok-4.7')];   // 开始用新型号
  await host.curve();
  assert.deepEqual(Object.keys(pricesOf(host).models), ['claude-opus-5-5', 'xai/grok-4.7']);
  assert.equal(host.fetches.length, 1, '没有重拉');
  assert.equal(pricesOf(host).fetchedAt, before.fetchedAt);
});

test('Models.dev 只补缺价，两路刷新各自保留上次成功的报价', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now), day = 24 * 3_600_000;
  const model = 'opencode-go/minimax-m4';
  const usage = [named(at, model), named(at, 'claude-opus-5-5'), named(at, 'plan-only')];
  const fallbackOf = host => host.written.find(item => item.key === 'prices/models-dev')?.spec;

  const first = fake({ state, usage });
  first.modelsDev = {
    'opencode-go': { models: { 'minimax-m4': { cost: { input: 0.8, output: 3.1, cache_read: 0.05 } } } },
    minimax: { models: { 'MiniMax-M4': { cost: { input: 0.9, output: 4 } } } },
    'minimax-coding-plan': { models: { 'plan-only': { cost: { input: 0, output: 0 } } } },
    anthropic: { models: { 'claude-opus-5-5': { cost: { input: 8, output: 25 } } } },
  };
  activate(first.coda);
  await first.boot();
  assert.equal(first.modelsDevFetches.length, 1);
  const supplemental = { record: 'prices', source: 'models.dev', fetchedAt: now, normalized: true, models: { [model]: [0.8, 3.1, 0.05, 0] } };
  assert.deepEqual(fallbackOf(first), supplemental, 'LiteLLM 离线时仍可用补充源，优先匹配供应商且忽略零价占位');
  assert.equal(pricesOf(first).source, 'builtin');
  deactivate();

  const second = fake({ state, usage });
  second.litellm = LITELLM;
  activate(second.coda);
  await second.boot();
  assert.equal(second.modelsDevFetches.length, 0);
  assert.deepEqual(fallbackOf(second), supplemental, '重启后读取上次的报价');
  mock.timers.tick(day);
  await second.sync();
  assert.equal(second.modelsDevFetches.length, 1);
  assert.deepEqual(fallbackOf(second), supplemental, '补充源离线时保留旧报价');
  assert.deepEqual(pricesOf(second).models, { 'claude-opus-5-5': [4, 20, 0.2, 5] });

  second.litellm = { ...LITELLM, [model]: { litellm_provider: 'opencode_go', input_cost_per_token: 1e-6, output_cost_per_token: 4e-6 } };
  mock.timers.tick(day);
  second.usage = usage.map(row => ({ ...row, start: startOfBucket(now + 2 * day) }));
  await second.sync();
  assert.deepEqual(pricesOf(second).models[model], [1, 4, 0, 0]);
  assert.equal(fallbackOf(second), undefined, '主来源补齐后不再发布补充报价');
  deactivate();
});

test('跨价源两阶段：LiteLLM 只有基础型号、Models.dev 有完整 -thinking 型号时，-thinking 记在 Models.dev 的价格记录里，不按 LiteLLM 剥尾缀的基础价', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now);
  const usage = [named(at, 'claude-opus-5-5-thinking'), named(at, 'claude-opus-5-5-high')];
  const host = fake({ state, usage });
  host.litellm = LITELLM;
  host.modelsDev = { anthropic: { models: { 'claude-opus-5-5-thinking': { cost: { input: 9, output: 45, cache_read: 0.9 } } } } };
  activate(host.coda);
  await host.boot();
  const supplement = host.written.find(item => item.key === 'prices/models-dev')?.spec;
  assert.deepEqual(supplement.models, { 'claude-opus-5-5-thinking': [9, 45, 0.9, 0] });
  // 两边都没有完整型号的才剥尾缀，按主价源的基础型号计价。
  assert.deepEqual(pricesOf(host).models, { 'claude-opus-5-5-high': [4, 20, 0.2, 5] });
  deactivate();
});

// ——— 和好友之间的借用 ———

test('借用：本机执行记录对上好友插件的借用对照，写成这台的 lending 记录（只在本机目录，不经网关发布）；对不上、没有权限、没装好友插件都不写', async t => {
  freeze(t);
  const PAL = `ed25519:${'1'.repeat(64)}`, RUNTIME = 'b0000000-0000-4000-8000-000000000001';
  const fact = over => ({ providerId: RUNTIME, executionId: `e-${over.i}`, authorizationId: null, targetId: RUNTIME, participantId: 'p', turnId: 't',
    startedAt: now - 3_600_000, endedAt: now - 3_590_000, state: 'completed', usage: { asked: 'claude-opus-5-5', input: 10, output: 2 } });
  const state = mkdir(t), host = fake({ state, usage: [bucket(startOfBucket(now))] });
  // 分页读全：60 条跨两页。
  host.executions = Array.from({ length: 60 }, (_, i) => fact({ i }));
  host.lendingEntries = [{ owner: 'other', local: false, status: { lent: [], borrowed: [{ providerId: RUNTIME, authorizationId: 'a', friend: PAL, agent: 'claude-sdk', title: 'Claude', available: true }] } }];
  activate(host.coda);
  await openAndSync(host);
  const lending = host.written.find(item => item.key === 'lending/0');
  assert.ok(lending, '对得上好友就写 lending 记录');
  assert.deepEqual(lending.spec.body.friends, [PAL]);
  assert.equal(lending.spec.body.rows.reduce((sum, row) => sum + row[9], 0), 60);
  assert.ok(!host.published.some(item => JSON.stringify(item).includes(RUNTIME)), '借用不经好友网关发布');
  deactivate();

  for (const [what, set] of [['对不上好友', h => { h.lendingEntries = [{ local: false, status: { lent: [], borrowed: [] } }]; }], ['没有 executions 权限', h => { h.executions = gone('forbidden'); }], ['没装好友插件', h => { h.lendingEntries = gone('not_found'); }]]) {
    const other = fake({ state: mkdir(t), usage: [bucket(startOfBucket(now))] });
    other.executions = host.executions;
    other.lendingEntries = host.lendingEntries;
    set(other);
    activate(other.coda);
    await openAndSync(other);
    assert.equal(other.written.find(item => item.spec.record === 'lending'), undefined, what);
    deactivate();
  }
});

test('借用：借用记录写不进去时去掉它们再写一次，用量、榜单与状态照常更新', async t => {
  freeze(t);
  const PAL = `ed25519:${'1'.repeat(64)}`, RUNTIME = 'b0000000-0000-4000-8000-000000000001';
  const host = fake({ state: mkdir(t), usage: [bucket(startOfBucket(now))] });
  host.executions = [{ providerId: RUNTIME, executionId: 'e-1', authorizationId: 'a', startedAt: now - 3_600_000, endedAt: now - 3_590_000, state: 'completed', usage: { asked: 'opus', input: 1 } }];
  host.lendingEntries = [{ local: false, status: { lent: [], borrowed: [{ providerId: RUNTIME, authorizationId: 'a', friend: PAL, agent: 'claude-sdk', title: 'Claude', available: true }] } }];
  const replace = host.coda.replace;
  host.coda.replace = async (kind, items) => {
    if (items.some(item => item.spec.record === 'lending')) throw Object.assign(new Error('记录太大'), { code: 'invalid_input' });
    return replace(kind, items);
  };
  activate(host.coda);
  await openAndSync(host);
  assert.ok(host.written.some(item => item.spec.record === 'usage'), '用量照常写进去');
  assert.ok(!host.written.some(item => item.spec.record === 'lending'));
  deactivate();
});

test('借用：执行记录太多没读全时照样汇总，记录标 incomplete', async t => {
  freeze(t);
  const PAL = `ed25519:${'1'.repeat(64)}`, MINE = 'c0000000-0000-4000-8000-000000000002';
  const host = fake({ state: mkdir(t), usage: [bucket(startOfBucket(now))] });
  host.lendingEntries = [{ local: true, status: { lent: [{ authorizationId: 'g-1', friend: PAL, subject: 'rootAuthor', agent: 'x', agentId: 'codex', title: 'Codex' }], borrowed: [] } }];
  // 每页都说还有更多：读到上限就停。
  const query = host.coda.query;
  let pages = 0;
  host.coda.query = async (ref, operation, input, options) => {
    if (ref.kind === 'coda/usage@1' && operation === 'executions') {
      pages += 1;
      return { facts: [{ providerId: MINE, executionId: `e-${String(pages).padStart(6, '0')}`, authorizationId: 'g-1', startedAt: now - 1000, endedAt: now - 500, state: 'completed', usage: { asked: 'opus', input: 1 } }], more: true };
    }
    return query(ref, operation, input, options);
  };
  activate(host.coda);
  await openAndSync(host);
  const [part] = host.written.filter(item => item.spec.record === 'lending');
  assert.equal(part.spec.body.incomplete, true);
  assert.equal(pages, 4000);
  deactivate();
});

// ——— 本机曲线与借用记录一起刷新 ———

// 本机有一条借自好友的授权；executions 里的借用轮次与读 executions 的次数都从这里看。
function borrowing(t) {
  const PAL = `ed25519:${'1'.repeat(64)}`, RUNTIME = 'b0000000-0000-4000-8000-000000000001';
  const host = fake({ state: mkdir(t), usage: [bucket(startOfBucket(now))] });
  const run = i => ({ providerId: RUNTIME, executionId: `e-${i}`, authorizationId: 'a', startedAt: now - 3_600_000, endedAt: now - 3_590_000, state: 'completed', usage: { asked: 'claude-opus-5-5', input: 10 } });
  host.executions = [run(1)];
  host.lendingEntries = [{ local: false, status: { lent: [], borrowed: [{ providerId: RUNTIME, authorizationId: 'a', friend: PAL, agent: 'claude-sdk', title: 'Claude', available: true }] } }];
  const rig = { host, run, reads: 0, turns: () => host.written.find(item => item.key === 'lending/0')?.spec.body.rows.reduce((sum, row) => sum + row[9], 0) };
  const query = host.coda.query;
  host.coda.query = async (ref, operation, ...rest) => { if (ref.kind === 'coda/usage@1' && operation === 'executions') rig.reads += 1; return query(ref, operation, ...rest); };
  return rig;
}

test('曲线每分钟重算时本机用量有变化，就先读借用记录，最新曲线与借用记录在同一次 replace 里一起写进目录', async t => {
  freeze(t);
  const rig = borrowing(t), { host } = rig, at = startOfBucket(now);
  activate(host.coda);
  await host.boot();
  assert.equal(rig.turns(), 1);
  host.executions.push(rig.run(2));
  host.usage = [bucket(at, { input: 50 })];
  rig.reads = 0;
  const before = host.replaces;
  await host.curve();
  assert.ok(rig.reads >= 1, '用量变了，借用记录跟着读');
  assert.equal(host.replaces - before, 1, '曲线与借用记录是同一次 replace');
  assert.equal(slotsTotal(host.usageRecords().find(spec => spec.kind === todayKind)), 156);
  assert.equal(rig.turns(), 2);
});

test('曲线每分钟重算时本机用量没有变化（连续空闲、只有时钟走、读不到用量），不翻页读执行记录', async t => {
  freeze(t);
  const rig = borrowing(t), { host } = rig;
  failUsage(host);
  activate(host.coda);
  await host.boot();
  rig.reads = 0;
  await host.curve();
  await host.curve();
  mock.timers.tick(31 * 60_000);          // 曲线窗口滚过一个槽，用量没有新增
  host.executions.push(rig.run(2));
  await host.curve();
  host.usageFails = true;
  await host.curve();
  assert.equal(rig.reads, 0);
  assert.equal(rig.turns(), 1);
});

test('10 分钟同步在曲线没变化时照样兜底刷新借用记录（迟到的回执、授权变动）', async t => {
  freeze(t);
  const rig = borrowing(t), { host } = rig;
  activate(host.coda);
  await host.boot();
  host.executions.push(rig.run(2));
  await host.curve();
  assert.equal(rig.turns(), 1, '曲线没变化，借用记录等同步');
  await host.sync();
  assert.equal(rig.turns(), 2);
});

test('曲线触发的借用记录读取遇到瞬时错误：下一分钟没有新用量也重试，成功后写进目录，再下一分钟静止时不再扫库', async t => {
  freeze(t);
  const rig = borrowing(t), { host } = rig, at = startOfBucket(now);
  activate(host.coda);
  await host.boot();
  host.executions.push(rig.run(2));
  host.usage = [bucket(at, { input: 50 })];
  host.executions = Object.assign(new Error('boom'), { code: 'internal' });
  rig.reads = 0;
  await host.curve();
  assert.equal(rig.reads, 1, '用量变了，读借用记录，抛错');
  assert.equal(rig.turns(), 1);
  assert.equal(slotsTotal(host.usageRecords().find(spec => spec.kind === todayKind)), 156, '新曲线照样写');
  host.executions = [rig.run(1), rig.run(2)];
  await host.curve();
  assert.equal(rig.reads, 2, '没有新用量，也补读一次');
  assert.equal(rig.turns(), 2);
  await host.curve();
  assert.equal(rig.reads, 2, '读成功了，静止时不再扫库');
});

// ——— coda/token-lending：借用汇总随分享发给好友 ———

const lendingKind = 'coda/token-lending';
const PAL_AUTHOR = `ed25519:${'1'.repeat(64)}`, RUNTIME_ID = 'b0000000-0000-4000-8000-000000000001';
const lendingSpecs = host => host.usageRecords().filter(spec => spec.kind === lendingKind);

test('借用同步：读得到执行记录就随用量发布 coda/token-lending 月块（按型号的数加直接对端，没有授权、执行号），本机目录里是同一份；只出现在借用里的型号也有价格', async t => {
  freeze(t);
  const rig = borrowing(t), { host } = rig;
  // 随机来源 UUID 也可能含有 e-1，执行号用不会和它相撞的标记，仍检查整个发布内容。
  const executionId = 'private-execution-1';
  host.executions[0].executionId = executionId;
  activate(host.coda);
  await host.boot();
  const [spec] = lendingSpecs(host), sourceId = spec.sourceId, month = monthOf(now);
  assert.equal(spec.id, `${sourceId}/${month}`);
  assert.equal(spec.author, AUTHOR);
  assert.deepEqual(spec.body, { v: 1, models: ['claude-opus-5-5'], rows: [[Math.floor((now - 3_600_000) / 3_600_000) * 3_600_000, 0, 0, 10, 0, 0, 0, 1]], incomplete: false, normalized: true,
    peers: [PAL_AUTHOR], peerRows: [[0, 0, 10, 0, 0, 0, 1]] });
  const sent = host.published.filter(item => item.kind === lendingKind);
  assert.deepEqual(sent, [{ kind: lendingKind, id: spec.id, body: spec.body }]);
  assert.ok(!JSON.stringify(host.published).includes(RUNTIME_ID) && !JSON.stringify(host.published).includes(executionId) && !JSON.stringify(host.published).includes('"a"'), '没有出借方运行时、执行号与授权号');
  assert.deepEqual(JSON.stringify(host.published).split(PAL_AUTHOR).length - 1, 1, '好友的公钥只在借用块的 peers 里出现一次');
  assert.equal(host.state().syncState, 'synced');
  assert.ok(Object.keys(indexOf(host.coda.plugin.state)).some(key => key.endsWith(`:${lendingKind}:${spec.id}`)));
  assert.ok(host.written.find(item => item.key === 'prices').spec.models['claude-opus-5-5'], '借用独有的型号也能对上价');
  const { lending } = host.summary(startOfBucket(now) - 86_400_000, now + 1);
  assert.deepEqual(lending.byModel.get('claude-opus-5-5').map(cell => [cell.dir, cell.friend, cell.totalTokens]), [['in', PAL_AUTHOR, 10]], '自己的页面看得到借自谁');
});

test('借用同步：本机执行记录读得到、近 32 天没有借用时，当前月照样发一条空汇总（真实的 0）；读不到（没权限、没装好友插件、瞬时错误）不生成记录，也不发假的 0', async t => {
  freeze(t);
  const empty = fake({ state: mkdir(t), usage: [bucket(startOfBucket(now))] });
  empty.executions = [];
  empty.lendingEntries = [{ local: false, status: { lent: [], borrowed: [] } }];   // 好友插件算完了、没有任何授权：至少一条空对照
  activate(empty.coda);
  await empty.boot();
  assert.deepEqual(lendingSpecs(empty).map(spec => [spec.id.slice(-7), spec.body]), [[monthOf(now), { v: 1, models: [], rows: [], incomplete: false, normalized: true, peers: [], peerRows: [] }]]);
  assert.deepEqual(empty.published.filter(item => item.kind === lendingKind).map(item => item.body.rows), [[]]);
  deactivate();
  for (const [what, set] of [['没有 executions 权限', h => { h.executions = gone('forbidden'); }], ['没装好友插件', h => { h.executions = []; h.lendingEntries = gone('not_found'); }],
    ['读取抛错', h => { h.executions = Object.assign(new Error('boom'), { code: 'internal' }); }]]) {
    const host = fake({ state: mkdir(t), usage: [bucket(startOfBucket(now))] });
    set(host);
    activate(host.coda);
    await host.boot();
    assert.deepEqual([lendingSpecs(host).length, host.published.filter(item => item.kind === lendingKind).length], [0, 0], what);
    assert.deepEqual(kindsOf(host.published), [dayKind, todayKind], `${what}：消耗记录照常发布`);
    assert.equal(host.state().syncState, 'synced', what);
    deactivate();
  }
});

test('借用同步：好友插件还没写出任何借用对照（friends/agent-lending@1 返回 []）按未就绪处理：保留旧快照、不发假的 0、不撤回旧块，下一轮再读', async t => {
  freeze(t);
  const rig = borrowing(t), { host } = rig;
  activate(host.coda);
  await host.boot();
  const [before] = lendingSpecs(host), sentBefore = host.published.length, detailBefore = lendingDetail(host).length;
  host.lendingEntries = [];
  host.executions = [];
  host.usage = [bucket(startOfBucket(now), { input: 55 })];
  await host.sync();
  assert.deepEqual(lendingSpecs(host).map(spec => spec.body), [before.body], '旧的借用汇总留着');
  assert.equal(lendingDetail(host).length, detailBefore, '旧的 lending 明细留着');
  assert.ok(host.published.slice(sentBefore).every(item => item.kind !== lendingKind), '不发布零块');
  assert.deepEqual(retracts(host), [], '不撤回旧块');
  host.lendingEntries = [{ local: false, status: { lent: [], borrowed: [] } }];
  await host.sync();
  assert.deepEqual(host.published.filter(item => item.kind === lendingKind).at(-1).body.rows, [], '收到至少一条（哪怕是空的）对照就读全了，这时才发布真实的 0');
});

test('借用同步：之后一次读失败，留着上次读到的汇总、不再发布它，用量照常发布、同步状态不受影响；读成功后恢复', async t => {
  freeze(t);
  const rig = borrowing(t), { host } = rig;
  activate(host.coda);
  await host.boot();
  const [before] = lendingSpecs(host), sentBefore = host.published.length;
  host.executions = Object.assign(new Error('boom'), { code: 'internal' });
  host.usage = [bucket(startOfBucket(now), { input: 77 })];
  await host.sync();
  assert.deepEqual(lendingSpecs(host).map(spec => spec.body), [before.body], '上次的汇总还在本机目录里');
  assert.deepEqual(kindsOf(host.published.slice(sentBefore)), [dayKind, todayKind], '用量变了照发，借用汇总没读成就不发');
  assert.equal(host.state().syncState, 'synced');
  assert.equal(host.state().error, null);
  host.executions = [rig.run(1), rig.run(2)];
  await host.sync();
  assert.equal(host.published.filter(item => item.kind === lendingKind).at(-1).body.rows[0][7], 2);
});

test('借用同步：好友与自己别的设备的借用汇总照样镜像（本机自己的不镜像），同步也不撤好友和别的设备的', async t => {
  freeze(t);
  const month = monthOf(now), body = { v: 1, models: ['opus'], rows: [[Math.floor(now / 3_600_000) * 3_600_000 - 3_600_000, 0, 0, 5, 0, 0, 0, 1]], incomplete: false };
  const records = [
    { author: FRIEND, kind: lendingKind, id: `phone/${month}`, version: 2, local: false, body },
    { author: AUTHOR, kind: lendingKind, id: `tablet/${month}`, version: 1, local: false, body },
  ];
  const rig = borrowing(t), { host } = rig;
  host.records.push(...records);
  activate(host.coda);
  await host.boot();
  const sourceId = lendingSpecs(host)[0].sourceId;
  host.records.push({ author: AUTHOR, kind: lendingKind, id: `${sourceId}/${month}`, version: 5, local: true, body });
  await host.sync();
  assert.deepEqual(host.mirrored().filter(spec => spec.kind === lendingKind).map(spec => [spec.author === FRIEND ? 'friend' : 'me', spec.id, spec.version]).sort(),
    [['friend', `phone/${month}`, 2], ['me', `tablet/${month}`, 1]]);
  const { borrowed } = host.summary(startOfBucket(now) - 86_400_000, now + 1);
  assert.deepEqual([...borrowed].map(([author, { models }]) => [author, models[0].totalTokens]), [[FRIEND, 5]], '点开好友看得到 TA 的借入');
  assert.deepEqual(retracts(host), [], '没有要清理的：好友与别的设备的记录一条也没撤');
  assert.ok(Object.keys(indexOf(host.coda.plugin.state)).some(key => key.endsWith(`:${lendingKind}:${sourceId}/${month}`)), '本机发过的借用块留在索引里');
});

test('借用同步：月块拆法变了，同月不再用的旧借用块被逐条撤回；换成机器 ID 后，旧随机 UUID 的借用块也撤', async t => {
  const state = mkdir(t), at = Date.UTC(2026, 10, 20, 10, 5), RUNTIME = RUNTIME_ID;
  mock.timers.enable({ apis: ['Date'], now: at });
  t.after(() => mock.timers.reset());
  const host = fake({ state, usage: [bucket(Date.UTC(2026, 10, 1, 1))] });
  const run = (day, hour, model) => ({ providerId: RUNTIME, executionId: `e-${day}-${hour}-${model}`, authorizationId: 'a', startedAt: Date.UTC(2026, 10, day, hour, 1), endedAt: Date.UTC(2026, 10, day, hour, 2), state: 'completed', usage: { asked: `model-${model}`, input: 123_456, output: 1 } });
  host.executions = [run(2, 1, 0)];
  host.lendingEntries = [{ local: false, status: { lent: [], borrowed: [{ providerId: RUNTIME, authorizationId: 'a', friend: PAL_AUTHOR, agent: 'claude-sdk', title: 'Claude', available: true }] } }];
  activate(host.coda);
  await openAndSync(host);
  const sourceId = sourceIdOf(state);
  assert.deepEqual(host.published.filter(item => item.kind === lendingKind).map(item => item.id), [`${sourceId}/2026-11`]);
  host.executions = Array.from({ length: 20 * 24 * 4 }, (_, i) => run(1 + Math.floor(i / 96), Math.floor(i / 4) % 24, i % 4));
  await host.sync();
  assert.deepEqual(host.published.filter(item => item.kind === lendingKind).slice(1).map(item => item.id), [`${sourceId}/2026-11-w1`, `${sourceId}/2026-11-w2`, `${sourceId}/2026-11-w3`], '带着直接对端放不进半月块，拆到周');
  assert.deepEqual(retracts(host).filter(([kind]) => kind === lendingKind), [[lendingKind, `${sourceId}/2026-11`]]);
  assert.ok(host.published.filter(item => item.kind === lendingKind).every(item => Buffer.byteLength(JSON.stringify(item.body)) <= 60 * 1024));
  assert.ok(!Object.keys(indexOf(state)).some(key => key.endsWith(`:${lendingKind}:${sourceId}/2026-11`)));
  deactivate();

  const old = '11111111-2222-3333-4444-555555555555', other = mkdir(t);
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, 'source.json'), JSON.stringify({ sourceId: old }));
  writeFileSync(join(other, 'published.json'), JSON.stringify({ [`${AUTHOR}:${lendingKind}:${old}/2026-11`]: 'x', [`${AUTHOR}:${lendingKind}:someone-else/2026-11`]: 'x' }));
  const moved = fake({ state: other, usage: [bucket(Date.UTC(2026, 10, 1, 1))] });
  moved.machine = 'machine-1';
  moved.truncate = true;
  activate(moved.coda);
  await openAndSync(moved);
  assert.deepEqual(retracts(moved), [[lendingKind, `${old}/2026-11`]], '旧 UUID 名下的借用块也撤，别人的不动');
});

test('借用同步：换了 sourceId 后借用对照返回 [] （好友插件未就绪）时只撤旧来源的消耗记录、借用块留着，对照就绪后的那轮再撤', async t => {
  freeze(t);
  const old = '11111111-2222-3333-4444-555555555555', state = mkdir(t);
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, 'source.json'), JSON.stringify({ sourceId: old }));
  writeFileSync(join(state, 'published.json'), JSON.stringify({ [`${AUTHOR}:${dayKind}:${old}/2026-11`]: 'x', [`${AUTHOR}:${lendingKind}:${old}/2026-11`]: 'x' }));
  const host = fake({ state, usage: [bucket(Date.UTC(2026, 10, 1, 1))] });
  host.machine = 'machine-1';
  host.executions = [];
  host.lendingEntries = [];
  activate(host.coda);
  await openAndSync(host);
  assert.deepEqual(retracts(host), [[dayKind, `${old}/2026-11`]], '对照未就绪：旧消耗记录照常撤，旧借用块先留着');
  host.lendingEntries = [{ local: false, status: { lent: [], borrowed: [] } }];
  await host.sync();
  assert.deepEqual(retracts(host).filter(([kind]) => kind === lendingKind), [[lendingKind, `${old}/2026-11`]], '对照就绪后再撤旧借用块');
});

test('协议：coda/token-lending 的记录体 v1 与消耗记录互斥；lending 记录的授权可带 chain 字符串数组；借用汇总的说明写明只带直接对端公钥，不含授权号与额度', () => {
  const usage = { record: 'usage', kind: lendingKind, id: 'dev/2026-11', author: null, sourceId: 'dev', legacy: [], body: { v: 1, models: ['opus'], rows: [[3_600_000, 1, 0, 1, 2, 3, 4, 5]], incomplete: false } };
  const problem = spec => pointProblem(PROTOCOL.spec, spec, 'spec');
  assert.equal(problem(usage), null);
  assert.equal(problem({ ...usage, body: { ...usage.body, rows: [], models: [] } }), null);
  for (const bad of [{ ...usage, body: { ...usage.body, v: 3 } }, { ...usage, body: { v: 1, models: [], rows: [] } }, { ...usage, body: { ...usage.body, rows: [[1, 2, 3]] } },
    { ...usage, kind: dayKind }, { ...usage, kind: todayKind, body: usage.body }, { ...usage, kind: dayKind, body: { v: 3, days: {} }, extra: 1 }]) assert.notEqual(problem(bad), null);
  assert.equal(problem({ ...usage, kind: dayKind, body: { v: 3, days: {} } }), null);
  const lending = chain => ({ record: 'lending', body: { friends: [FRIEND], grants: [{ key: 'in:p:a', title: 't', agent: 'x', ...(chain === undefined ? {} : { chain }) }], models: ['opus'], rows: [[0, 2, 0, 0, 0, 1, 1, 1, 1, 1]], quotas: [], incomplete: false } });
  for (const chain of [undefined, ['hop-1', 'hop-2']]) assert.equal(problem(lending(chain)), null);
  for (const chain of ['hop', [], [1]]) assert.notEqual(problem(lending(chain)), null);
  // 直接对端扩展：peers 是去重的公钥、peerRows 每项 7 个非负整数、peerDetailOmitted 只有 budget 与 unresolved；旧版的记录体照样合协议。
  const PEER = `ed25519:${'a'.repeat(64)}`, extended = extra => ({ ...usage, body: { ...usage.body, ...extra } });
  assert.equal(problem(extended({ normalized: true, peers: [PEER], peerRows: [[0, 0, 1, 2, 3, 4, 5]] })), null);
  assert.equal(problem(extended({ peers: [], peerRows: [] })), null);
  assert.equal(problem(extended({ peerDetailOmitted: 'budget' })), null);
  assert.equal(problem(extended({ peerDetailOmitted: 'unresolved' })), null);
  // 逐行未归属：unresolvedRows 每项 6 个非负整数 [行序号, input, output, cacheRead, cacheWrite, 回合]。
  assert.equal(problem(extended({ normalized: true, peers: [PEER], peerRows: [[0, 0, 1, 2, 3, 4, 5]], unresolvedRows: [[0, 1, 2, 3, 4, 5]] })), null);
  assert.equal(problem(extended({ peers: [], peerRows: [], unresolvedRows: [] })), null);
  for (const bad of [{ peers: ['x'] }, { peers: [PEER, PEER] }, { peerRows: [[0, 0, 1, 2, 3, 4]] }, { peerRows: [[0, 0, 1, 2, 3, 4, -5]] }, { peerDetailOmitted: 'other' },
    { unresolvedRows: [[0, 1, 2, 3, 4]] }, { unresolvedRows: [[0, 1, 2, 3, 4, 5, 6]] }, { unresolvedRows: [[0, 1, 2, 3, 4, -5]] }, { unresolvedRows: [[0, 1, 2, 3, 4, 5.5]] }, { unresolvedRows: 'x' }]) assert.notEqual(problem(extended(bad)), null, JSON.stringify(bad));
  const description = PROTOCOL.spec.oneOf.find(one => one.title === '借用汇总').description;
  assert.match(description, /不含授权号、执行号与额度/);
  assert.match(description, /peers.*peerRows.*unresolvedRows.*peerDetailOmitted: budget/);
});

// ——— 借用读取的两份本地投影 ———

const lendingDetail = host => host.written.filter(item => item.spec.record === 'lending');

test('借用读取：瞬时错误（含服务还没就绪）两份本地投影一起留着、不发布；明确没有这组能力（没权限、没装好友插件）两份一起清空，用量照常', async t => {
  freeze(t);
  for (const [what, set] of [['forbidden', h => { h.executions = gone('forbidden'); }], ['not_found', h => { h.lendingEntries = gone('not_found'); }]]) {
    const rig = borrowing(t), { host } = rig;
    activate(host.coda);
    await host.boot();
    assert.deepEqual([lendingDetail(host).length, lendingSpecs(host).length], [1, 1]);
    const [kept] = lendingSpecs(host), sent = host.published.length;
    for (const code of ['service_unavailable', 'internal']) {
      host.executions = Object.assign(new Error('暂时读不到'), { code });
      host.usage = [bucket(startOfBucket(now), { input: code.length })];
      await host.sync();
      assert.deepEqual([lendingDetail(host).length, lendingSpecs(host).map(spec => spec.body)], [1, [kept.body]], `${code}：两份都留着`);
    }
    assert.ok(host.published.slice(sent).every(item => item.kind !== lendingKind), '读不成不发布借用汇总');
    host.executions = [rig.run(1)];
    set(host);
    host.usage = [bucket(startOfBucket(now), { input: 3 })];
    await host.sync();
    assert.deepEqual([lendingDetail(host).length, lendingSpecs(host).length], [0, 0], `${what}：两份一起清空`);
    assert.equal(host.state().syncState, 'synced');
    deactivate();
  }
});

test('借用同步：读全了的这一轮，本机名下已发布却不在这份快照里的借用块一并撤回（轮次改记到别的月，旧月最后一块不残留）；读不成不误撤', async t => {
  const at = Date.UTC(2026, 2, 5, 10), feb = Date.UTC(2026, 1, 20, 10);
  mock.timers.enable({ apis: ['Date'], now: at });
  t.after(() => mock.timers.reset());
  const state = mkdir(t), host = fake({ state, usage: [bucket(startOfBucket(at))] });
  const run = (i, when) => ({ providerId: RUNTIME_ID, executionId: `e-${i}`, authorizationId: 'a', startedAt: when, endedAt: when + 1000, state: 'completed', usage: { asked: 'claude-opus-5-5', input: 10 } });
  host.executions = [run(1, feb), run(2, at - 3_600_000)];
  host.lendingEntries = [{ local: false, status: { lent: [], borrowed: [{ providerId: RUNTIME_ID, authorizationId: 'a', friend: PAL_AUTHOR, agent: 'claude-sdk', title: 'Claude', available: true }] } }];
  activate(host.coda);
  await host.boot();
  const sourceId = sourceIdOf(state), sent = () => host.published.filter(item => item.kind === lendingKind).map(item => item.id);
  assert.deepEqual(sent(), [`${sourceId}/2026-02`, `${sourceId}/2026-03`]);
  // 读不成：旧月的块不动。
  host.executions = Object.assign(new Error('boom'), { code: 'internal' });
  await host.sync();
  assert.deepEqual(retracts(host), []);
  // 二月那一轮改记到了三月（或已没有）：这一轮读全了，二月那块不在快照里，撤回；三月的留着。
  host.executions = [run(2, at - 3_600_000)];
  await host.sync();
  assert.deepEqual(retracts(host), [[lendingKind, `${sourceId}/2026-02`]]);
  assert.ok(!Object.keys(indexOf(state)).some(key => key.endsWith(`:${lendingKind}:${sourceId}/2026-02`)));
  assert.ok(Object.keys(indexOf(state)).some(key => key.endsWith(`:${lendingKind}:${sourceId}/2026-03`)));
  assert.equal(host.state().syncState, 'synced');
});

test('借用块的清理只在借用快照读全时做：新快照没读全、又因对端拆成了周块时，同月的旧整月块一块不撤；之后读全了才撤', async t => {
  freeze(t);
  const state = mkdir(t), month = monthOf(now), RUNTIME = RUNTIME_ID;
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, 'source.json'), JSON.stringify({ source: 'machine', sourceId: 'machine-1', legacy: [] }));
  // 上一轮发过整月块（旧版或小快照的拆法）：本机索引里记着它。
  const old = `machine-1/${month}`;
  writeFileSync(join(state, 'published.json'), JSON.stringify({ [`${AUTHOR}:${lendingKind}:${old}`]: true }));
  const host = fake({ state, usage: [bucket(startOfBucket(now))] });
  host.machine = 'machine-1';
  host.lendingEntries = [{ local: false, status: { lent: [], borrowed: [{ providerId: RUNTIME, authorizationId: 'a', friend: PAL_AUTHOR, agent: 'claude-sdk', title: 'Claude', available: true }] } }];
  // 4000 条借用轮次（一周里每个整点 24 个型号）：整月、半月都放不下，拆成周块。
  const start = Date.UTC(2026, 2, 1);
  const facts = Array.from({ length: 4000 }, (_, i) => ({ providerId: RUNTIME, executionId: `e-${String(i).padStart(5, '0')}`, authorizationId: 'a', startedAt: start + (i % 168) * 3_600_000 + 60_000, endedAt: start + (i % 168) * 3_600_000 + 61_000,
    state: 'completed', usage: { asked: `model-${Math.floor(i / 168)}`, input: 10 + i, output: 1 } }));
  // 先是每页都说还有更多：读到 4000 页的上限就停，快照没读全。
  const query = host.coda.query;
  let tooMany = true, pages = 0;
  host.coda.query = async (ref, operation, input, options) => {
    if (tooMany && ref.kind === 'coda/usage@1' && operation === 'executions') return { facts: [facts[pages++]], more: true };
    return query(ref, operation, input, options);
  };
  activate(host.coda);
  await host.boot();
  const sent = () => host.published.filter(item => item.kind === lendingKind);
  assert.equal(pages, 4000);
  assert.ok(sent().length > 0 && sent().every(item => /\/2026-03-w[1-5]$/.test(item.id) && item.body.incomplete === true), '新快照没读全，拆成了周块');
  assert.ok(sent().every(item => item.id !== `machine-1/${month}`));
  assert.deepEqual(retracts(host), [], '同一个月里的旧整月块不撤：快照没读全，不知道旧块里的数是不是还在');
  assert.ok(`${AUTHOR}:${lendingKind}:${old}` in indexOf(state), '旧块的键留着');
  assert.equal(host.state().syncState, 'synced');
  // 读全了（同样的数据、同样的周块）：旧整月块这才撤，现用的周块一块不撤。
  tooMany = false;
  host.executions = facts;
  await host.sync();
  assert.ok(sent().some(item => item.body.incomplete === false), '读全后重发');
  assert.deepEqual(retracts(host), [[lendingKind, old]]);
  assert.ok(!(`${AUTHOR}:${lendingKind}:${old}` in indexOf(state)));
  assert.equal(host.state().syncState, 'synced');
});

test('借用同步：先发布了借用汇总，之后收回 executions 权限（forbidden），下次同步逐条带 id 撤回此前发布的借用块；撤回排队时整体不算 synced', async t => {
  freeze(t);
  for (const queued of [false, true]) {
    const rig = borrowing(t), { host } = rig, state = host.coda.plugin.state;
    activate(host.coda);
    await host.boot();
    const sourceId = sourceIdOf(state), id = `${sourceId}/${monthOf(now)}`;
    assert.deepEqual(host.published.filter(item => item.kind === lendingKind).map(item => item.id), [id]);
    host.executions = gone('forbidden');
    if (queued) host.retractStates[id] = 'queued';
    await host.sync();
    assert.deepEqual(retracts(host), [[lendingKind, id]], '带 id 撤回本机名下发布过的借用块');
    assert.deepEqual(lendingSpecs(host), []);
    if (queued) {
      assert.equal(host.state().syncState, 'queued', '撤回排了队：整体不算 synced');
      assert.ok(Object.keys(indexOf(state)).some(key => key.endsWith(`:${lendingKind}:${id}`)), '没撤完，索引留着下次再撤');
    } else {
      assert.equal(host.state().syncState, 'synced');
      assert.ok(!Object.keys(indexOf(state)).some(key => key.includes(`:${lendingKind}:`)));
    }
    deactivate();
  }
});

test('借用同步：某类用量发布暂停（paused）时收回 executions 权限，照样逐条带 id 撤回此前发布的借用块，整体状态仍是 paused', async t => {
  freeze(t);
  const rig = borrowing(t), { host } = rig, state = host.coda.plugin.state;
  activate(host.coda);
  await host.boot();
  const id = `${sourceIdOf(state)}/${monthOf(now)}`;
  host.pausedKinds = [dayKind];
  host.usage = [bucket(startOfBucket(now), { input: 99 })];
  host.executions = gone('forbidden');
  await host.sync();
  assert.deepEqual(retracts(host), [[lendingKind, id]], '用量暂停不挡借用块的撤回');
  assert.ok(!Object.keys(indexOf(state)).some(key => key.includes(`:${lendingKind}:`)));
  assert.equal(host.state().syncState, 'paused');
});

// 显式保留的带后缀名字（Magpie 把 p/m-free 映射成自身）：消耗榜、本机借用明细、同步的借用记录三处同一个型号键；本机映射只套本机 Magpie 的服务。
test('借用执行项也套本机同型号映射：p/m-free 映射成自身时，消耗榜、本机借用明细、同步借用记录与页面借用明细全是 p/m-free；非本机服务的执行项不套；旧版 Magpie（没有 normalized）补做一次归并', async t => {
  freeze(t);
  const FOREIGN = 'coda://openai-responses/99999999-8888-7777-6666-555555555555', MAGPIE = 'coda://openai-responses/11111111-2222-3333-4444-555555555555';
  const at = startOfBucket(now), lendingKind = 'coda/token-lending';
  const read = async (normalized, names = { 'p/m-free': 'p/m-free' }) => {
    const { host, run } = borrowing(t);
    host.usage = [viaMagpie(at, 'p/m-free')];
    host.sameNames = names;
    host.sameNormalized = normalized;
    const fact = (i, usage) => ({ ...run(i), usage });
    host.executions = [fact(1, { asked: 'p/m-free', service: MAGPIE, input: 10 }), fact(2, { asked: 'p/m-free', service: FOREIGN, input: 7 }),
      fact(3, { asked: 'p/m-free', service: MAGPIE, breakdown: [{ asked: 'p/m-free', input: 3 }, { served: 'real', input: 1 }] })];
    activate(host.coda);
    await host.boot();
    const lending = host.written.find(item => item.key === 'lending/0').spec.body, sync = host.published.find(item => item.kind === lendingKind).body;
    const summary = host.summary(...win());
    const result = { consumption: summary.mine.models.map(model => model.model), detail: lending.models.slice().sort(), synced: sync.models.slice().sort(), board: [...summary.lending.byModel.keys()].sort(),
      flags: [lending.normalized, sync.normalized] };
    deactivate();
    return result;
  };
  assert.deepEqual(await read(true), { consumption: ['p/m-free'], detail: ['p/m', 'p/m-free', 'real'], synced: ['p/m', 'p/m-free', 'real'], board: ['p/m', 'p/m-free', 'real'], flags: [true, true] },
    '本机服务的 p/m-free 保持原样（含 breakdown 子项）；别的服务的 p/m-free 是原始 ID，剥一次成 p/m');
  // 旧版 Magpie（没有 normalized）自动推导出的名字（p/m-free → m-free）补剥一次；用户显式配置的名字（p/m-free → p/m-free）原样。
  assert.deepEqual(await read(undefined, { 'p/m-free': 'm-free' }), { consumption: ['m'], detail: ['m', 'p/m', 'real'], synced: ['m', 'p/m', 'real'], board: ['m', 'p/m', 'real'], flags: [true, true] }, '旧版 Magpie：自动推导的映射补做一次归并');
  assert.deepEqual(await read(undefined), { consumption: ['p/m-free'], detail: ['p/m', 'p/m-free', 'real'], synced: ['p/m', 'p/m-free', 'real'], board: ['p/m', 'p/m-free', 'real'], flags: [true, true] }, '旧版 Magpie：显式配置的名字不改写');
});

test('同一轮同步与曲线重算里，消耗与借用共用一次映射查询（失败的结果也复用）：每轮只查 1 次，两边的型号键不分裂', async t => {
  freeze(t);
  const MAGPIE = 'coda://openai-responses/11111111-2222-3333-4444-555555555555', at = startOfBucket(now);
  const { host, run } = borrowing(t);
  host.usage = [viaMagpie(at, 'p/m-free')];
  host.sameNames = { 'p/m-free': 'p/m-free' };
  host.sameNormalized = true;
  const execution = i => ({ ...run(i), usage: { asked: 'p/m-free', service: MAGPIE, input: 10 } });
  host.executions = [execution(1)];
  const query = host.coda.query;
  let reads = 0, failed = false;
  host.coda.query = async (ref, ...rest) => {
    if (ref.kind === SAME) { reads += 1; if (!failed) { failed = true; throw new Error('timeout'); } }   // 第一次查询超时，之后的成功
    return query(ref, ...rest);
  };
  activate(host.coda);
  await host.boot();
  const lendingModels = () => host.written.find(item => item.key === 'lending/0').spec.body.models;
  const curveModels = () => {
    const spec = host.usageRecords().find(one => one.kind === todayKind);
    return [...new Set(readTodayRecord({ id: spec.id, body: spec.body }).slots.flatMap(slot => slot.rows).map(row => modelName(row)))];
  };
  assert.equal(reads, 1, '同步一轮：消耗与借用只查一次');
  assert.deepEqual([lendingModels(), curveModels(), host.summary(...win()).mine.models.map(model => model.model)], [['p/m'], ['p/m'], ['p/m']], '失败的结果两边共用：都没有映射，都是 p/m');
  host.usage = [viaMagpie(at, 'p/m-free', { input: 50 })];
  host.executions.push(execution(2));
  reads = 0;
  await host.curve();
  assert.equal(reads, 1, '曲线重算一轮：消耗与借用只查一次');
  assert.deepEqual([lendingModels(), curveModels()], [['p/m-free'], ['p/m-free']], '这次查询成功：两边都是 p/m-free');
  // 用不上映射的一轮一次也不查。
  host.usage = [bucket(at, { input: 70 })];
  host.executions = [{ ...run(3), usage: { asked: 'claude-opus-5-5', input: 10 } }];
  reads = 0;
  await host.curve();
  assert.equal(reads, 0);
});

// ——— 消费方签的 coda/resource-usage ———

const RU = 'coda/resource-usage';
const GUEST = `ed25519:${'d'.repeat(64)}`;
const dayOf = at => new Date(at).toISOString().slice(0, 10);
const slotAt = Math.floor(startOfBucket(now) / 1_800_000) * 1_800_000 - 1_800_000;
const receiptOf = (author, { id = `prov/${dayOf(slotAt)}`, version = 1, sig = 'aa', input = 1000, app = 'eggclaw-label' } = {}) => ({ author, kind: RU, id, version, audience: ['public'], sig,
  body: { v: 1, provider: id.slice(0, id.lastIndexOf('/')), day: dayOf(slotAt), unit: 'token', items: [{ app, model: { a: 'gpt-5', i: 'openai-responses' }, slots: [[slotAt, input, 0, 0, 0]] }] } });
const rankedBy = (host, prices = { 'gpt-5': [1.25, 10, 0.125, 0] }) => summarize(host.written.map(({ key, spec }) => ({ owner: 'me', location: 'Mac', local: true, id: key, version: '1', spec })), { from: win()[0], to: win()[1], prices });
// 只验回执的读取、翻页与去重：把写出去的记录当成一台还没有本机记账的提供机（旧版：状态里没有 provider、没有 metered）交给页面，回执照旧计入。
const receiptsOnly = host => summarize(host.written.filter(({ spec }) => spec.record !== 'metered').map(({ key, spec }) => {
  const { provider, ...rest } = spec;
  return { owner: 'me', location: 'Mac', local: true, id: key, version: '1', spec: spec.record === 'state' ? rest : spec };
}), { from: win()[0], to: win()[1], prices: { 'gpt-5': [1.25, 10, 0.125, 0] } });

test('没有好友网关：访客的未签桶不算机主自用、按本机记账以访客身份上榜并折算金额；本机提供的回执不再相加，只对账；旧后端读 receipts 报 not_found 时降级为空', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now);
  const host = fake({ state, usage: [bucket(at), tagged(at, GUEST)] });
  host.gateway = false;
  host.receipts = [receiptOf(GUEST)];
  host.plugins = [{ id: 'eggclaw-label', spec: { name: '小蛋标注' } }];
  activate(host.coda);
  await host.boot();
  const summary = rankedBy(host);
  assert.equal(summary.mine.input, 10, '访客的 1000 不记到机主头上');
  assert.ok(host.usageRecords().every(spec => spec.body.v === 3 && !JSON.stringify(spec.body).includes('"i":"openai-responses"')), '写进本机记录与发布的用量也不含访客的桶');
  const guest = summary.board.entries.find(entry => entry.author === GUEST);
  assert.equal(guest.totalTokens, 1000, '访客的未签桶按本机记账计入；同一笔的本机回执（另一个槽）不再相加');
  assert.ok(Math.abs(guest.cost - 0.00125) < 1e-9);
  assert.equal(guest.apps, undefined, '访客的 Agent 轮次没有应用标签');
  assert.deepEqual(guest.ledger, { meteredTokens: 1000, signedTokens: 1000, unsignedTokens: 1000, mismatch: 1, state: 'mismatch' }, '回执落在记账里没有的格：标不一致');
  assert.deepEqual(summary.board.friends, 0, '访客不是好友');
  const archiveStart = Math.floor((now - 32 * 86_400_000) / 86_400_000) * 86_400_000;
  assert.deepEqual(host.receiptReads[0], { from: archiveStart, limit: 100 }, '带上和归档窗口一致的时间下界');
  // 老后端：读 receipts 报 not_found，榜单照常、没有回执记录。
  const old = fake({ state: mkdir(t), usage: [bucket(at)] });
  old.gateway = false;
  activate(old.coda);
  await old.boot();
  assert.deepEqual(old.written.filter(({ spec }) => spec.record === 'resource-usage' || spec.record === 'plugins'), []);
  assert.equal(old.summary(...win()).mine.input, 10);
});

test('回执翻页读全（沿 nextCursor）；本地回执与好友镜像的同一 (作者, kind, id) 只计一次：version 大的，同 version 取 sig 字典序大的', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now);
  const host = fake({ state, usage: [bucket(at)], records: [
    { ...receiptOf(FRIEND, { input: 222, version: 2, sig: '20' }), local: false },
    { ...receiptOf(FRIEND, { id: `prov2/${dayOf(slotAt)}`, input: 333, version: 5, sig: 'aa' }), local: false },
    { ...receiptOf(FRIEND, { id: `prov3/${dayOf(slotAt)}`, input: 777, version: 1, sig: 'ff' }), cert: { x: 1 }, local: false },
  ] });
  host.receipts = [receiptOf(FRIEND, { input: 1, version: 1, sig: 'ff' }), receiptOf(FRIEND, { id: `prov2/${dayOf(slotAt)}`, input: 444, version: 5, sig: 'bb' }), receiptOf(GUEST, { input: 5 })];
  activate(host.coda);
  await host.boot();
  host.receipts.push(...Array.from({ length: 150 }, (_, i) => receiptOf(GUEST, { id: `extra${i}/${dayOf(slotAt)}`, input: 1 })));
  await host.sync();
  assert.deepEqual(host.receiptReads.slice(-2).map(input => input.after), [undefined, '100'], '翻了两页');
  assert.ok(host.calls.some(([, op, input]) => op === 'records' && input.kind === RU && input.includeAudience === true), '拉镜像时带 includeAudience');
  const summary = receiptsOnly(host);
  const friend = summary.board.entries.find(entry => entry.author === FRIEND);
  // prov/day：version 2（镜像）胜过 version 1（本地）；prov2/day：同 version 5，sig bb > aa 取本地的 444；带 cert 的镜像记录整条不要。
  assert.equal(friend.totalTokens, 222 + 444);
  assert.equal(summary.board.entries.find(entry => entry.author === GUEST).totalTokens, 5 + 150);
  assert.ok(host.mirrored().every(spec => spec.kind !== RU || (typeof spec.sig === 'string' && !('cert' in spec))));
  assert.ok(host.mirrored().some(spec => spec.kind === RU), '好友的资源消耗记录镜像进了目录');
});

test('coda/resource-usage 不进 SHARED_KINDS：不发布，清理旧来源也只撤自己发布的三种 kind，不撤好友或访客签的回执；回执随目录留着', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now);
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, 'source.json'), JSON.stringify({ source: 'machine', sourceId: 'machine-2', legacy: ['machine-1'] }));
  writeFileSync(join(state, 'published.json'), JSON.stringify({ [`${AUTHOR}:${todayKind}:machine-1`]: true }));
  const host = fake({ state, usage: [bucket(at)], records: [{ ...receiptOf(AUTHOR, { input: 900 }), local: false }] });
  host.receipts = [receiptOf(GUEST, { input: 5 })];
  activate(host.coda);
  await host.boot();
  assert.ok(host.published.every(one => one.kind !== RU));
  assert.ok(host.retractCalls.length > 0, '旧来源的清理照常跑');
  assert.ok(host.retractCalls.every(call => call.kind !== RU), '没有撤回资源消耗记录');
  assert.ok(host.records.some(one => one.kind === RU && one.body.items), '网关里的回执原样');
  assert.ok(host.written.some(({ spec }) => spec.record === 'resource-usage'), '本地回执留在目录里');
  assert.ok(host.written.some(({ spec }) => spec.record === 'mirror' && spec.kind === RU), '好友镜像的回执留在目录里');
  const source = readFileSync(new URL('../../../plugins/token-board/main.mjs', import.meta.url), 'utf8');
  assert.match(source, /const SHARED_KINDS = \[DAY_ARCHIVE_KIND, TODAY_CURVE_KIND, LENDING_SYNC_KIND\];/);
});

test('提供机状态里的 receiptSeq 变了才重读回执（去抖）；没变不读', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now);
  const host = fake({ state, usage: [bucket(at)] });
  host.receipts = [];
  activate(host.coda);
  await host.boot();
  assert.equal(host.usageWatches.length, 1);
  const reads = () => host.receiptReads.length, before = reads();
  host.usageWatches[0]({ type: 'MODIFIED', id: 'local', entry: { status: { receiptSeq: 7 } } });
  host.receipts = [receiptOf(GUEST, { input: 9 })];
  await host.debounced();
  assert.equal(reads(), before + 1);
  assert.equal(receiptsOnly(host).board.entries.find(entry => entry.author === GUEST)?.totalTokens, 9, '新回执写进了目录');
  delete held[MIRROR_DEBOUNCE_MS];
  host.usageWatches[0]({ type: 'MODIFIED', id: 'local', entry: { status: { receiptSeq: 7 } } });
  await host.debounced();
  assert.equal(reads(), before + 1, 'receiptSeq 没变不重读');
});

test('回执的受众：本地 receipts 与好友镜像都只接 audience 恰为 ["public"] 的，定向、多受众、缺省的一律不接入', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now);
  const odd = (author, id, audience) => ({ ...receiptOf(author, { id: `${id}/${dayOf(slotAt)}` }), ...(audience === undefined ? { audience: undefined } : { audience }) });
  const host = fake({ state, usage: [bucket(at)], records: [
    { ...odd(FRIEND, 'm-public', ['public']), local: false }, { ...odd(FRIEND, 'm-friends', ['friends']), local: false },
    { ...odd(FRIEND, 'm-both', ['public', 'friends']), local: false }, { ...odd(FRIEND, 'm-none'), local: false }] });
  host.receipts = [odd(GUEST, 'l-public', ['public']), odd(GUEST, 'l-direct', [AUTHOR]), odd(GUEST, 'l-empty', []), odd(GUEST, 'l-public-twice', ['public', 'public']), odd(GUEST, 'l-none')];
  activate(host.coda);
  await host.boot();
  assert.deepEqual(host.written.filter(({ spec }) => spec.record === 'resource-usage').map(({ spec }) => spec.id.split('/')[0]), ['l-public']);
  assert.deepEqual(host.mirrored().filter(spec => spec.kind === RU).map(spec => spec.id.split('/')[0]), ['m-public']);
});

test('回执跨页同版本：较大的 sig 在后一页也胜出，不被先到的丢掉', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now);
  const host = fake({ state, usage: [bucket(at)] });
  host.receipts = [receiptOf(GUEST, { input: 1, sig: '10' }), ...Array.from({ length: 120 }, (_, i) => receiptOf(GUEST, { id: `f${i}/${dayOf(slotAt)}`, input: 1 })), receiptOf(GUEST, { input: 2, sig: 'f0' })];
  activate(host.coda);
  await host.boot();
  const kept = host.written.filter(({ spec }) => spec.record === 'resource-usage' && spec.id === `prov/${dayOf(slotAt)}`);
  assert.deepEqual(kept.map(({ spec }) => spec.sig), ['f0']);
});

test('回执没读全（有更多却没有游标）或好友镜像被截断：留着上一份完整快照，不拿半份覆盖', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now);
  const host = fake({ state, usage: [bucket(at)], records: [{ ...receiptOf(FRIEND, { input: 50 }), local: false }] });
  host.receipts = [receiptOf(GUEST, { input: 5 }), receiptOf(GUEST, { id: `other/${dayOf(slotAt)}`, input: 6 })];
  activate(host.coda);
  await host.boot();
  const ids = () => host.written.filter(({ spec }) => spec.record === 'resource-usage').map(({ spec }) => spec.id).sort();
  assert.equal(ids().length, 2);
  host.receipts = [receiptOf(GUEST, { input: 99 })];
  host.receiptsBroken = true;
  host.records[0] = { ...receiptOf(FRIEND, { input: 77 }), local: false };
  host.truncate = true;
  await host.sync();
  assert.equal(ids().length, 2, '本地回执没读全：旧快照原样');
  assert.equal(host.state().receiptsIncomplete, true, '状态里标出回执没读全');
  assert.equal(host.written.find(({ spec }) => spec.record === 'resource-usage' && spec.id === `prov/${dayOf(slotAt)}`).spec.body.items[0].slots[0][1], 5);
  assert.equal(host.mirrored().find(spec => spec.kind === RU).body.items[0].slots[0][1], 50, '镜像被截断：旧的一份还在');
  host.receiptsBroken = false;
  host.truncate = false;
  await host.sync();
  assert.equal(ids().length, 1, '读全后换成新快照');
  assert.equal(host.state().receiptsIncomplete, false, '读全后清除');
  assert.equal(host.mirrored().find(spec => spec.kind === RU).body.items[0].slots[0][1], 77);
});

test('提供机记录明确可读却没声明 capabilities.resourceUsage：不查 receipts，清空已有的回执；能力回来再读', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now);
  const host = fake({ state, usage: [bucket(at)] });
  host.receipts = [receiptOf(GUEST, { input: 5 })];
  activate(host.coda);
  await host.boot();
  assert.equal(host.written.filter(({ spec }) => spec.record === 'resource-usage').length, 1);
  const reads = host.receiptReads.length;
  host.usageCapabilities = {};
  await host.sync();
  assert.equal(host.receiptReads.length, reads, '没声明能力就不查');
  assert.equal(host.written.filter(({ spec }) => spec.record === 'resource-usage').length, 0, '旧回执清空');
  host.usageCapabilities = { resourceUsage: true };
  await host.sync();
  assert.equal(host.written.filter(({ spec }) => spec.record === 'resource-usage').length, 1);
});

test('好友镜像的四种记录翻页没读全（游标重复）时一样留着上一份完整快照：已有的设备记录不被截断的前缀顶掉，读全后才换新', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now), feb = Date.UTC(2026, 1, 3, 4);
  const archive = buildArchiveBodies([bucket(feb), bucket(at)]), curve = buildTodayBody([bucket(at)], { now }), lendingBody = { v: 1, models: [], rows: [], incomplete: false };
  const record = (kind, id, body, version = 1) => ({ author: FRIEND, kind, id, version, local: false, body });
  const host = fake({ state, usage: [bucket(at)], records: [
    record(todayKind, 'dev1', curve), record(todayKind, 'dev2', curve),
    record(dayKind, 'dev1/2026-02', { v: 3, days: {} }), record(dayKind, `dev1/${monthOf(at)}`, archive[monthOf(at)]),
    record(lendingKind, 'dev1/2026-02', lendingBody), record(lendingKind, `dev1/${monthOf(at)}`, lendingBody),
    { ...receiptOf(FRIEND, { id: `prov1/${dayOf(slotAt)}`, input: 11 }), local: false }, { ...receiptOf(FRIEND, { id: `prov2/${dayOf(slotAt)}`, input: 22 }), local: false }] });
  activate(host.coda);
  await host.boot();
  const ids = () => host.mirrored().map(spec => `${spec.kind}:${spec.id}:${spec.version}`).sort();
  const full = ids();
  assert.equal(full.length, 8, '八条记录都镜像了');
  // 绕圈（游标 A→B→A）：每一种都只读到第一页、没读全；这时好友那边变了（dev2 与第一个月块、借用块、回执都撤了，dev1 升了版本），也不拿前缀覆盖旧快照。
  host.recordsLoop = true;
  host.records.splice(0, host.records.length, record(todayKind, 'dev1', curve, 2));
  await host.sync();
  assert.deepEqual(ids(), full, '截断的读取：四种记录的旧快照原样留着');
  assert.equal(host.state().receiptsIncomplete, true, '回执没读全照旧标出');
  // 读全后换成新快照。
  host.recordsLoop = false;
  await host.sync();
  assert.deepEqual(ids(), [`${todayKind}:dev1:2`]);
  assert.equal(host.state().receiptsIncomplete, false);
});

test('回执游标绕圈（A→B→A）：见过的游标就停，按没读全处理、留着旧快照并标出', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now);
  const host = fake({ state, usage: [bucket(at)] });
  host.receipts = [receiptOf(GUEST, { input: 5 })];
  activate(host.coda);
  await host.boot();
  assert.equal(host.state().receiptsIncomplete, false);
  host.receiptsLoop = true;
  const reads = host.receiptReads.length;
  await host.sync();
  assert.deepEqual(host.receiptReads.slice(reads).map(input => input.after), [undefined, 'A', 'B'], '第三页给回 A 就停');
  assert.equal(host.state().receiptsIncomplete, true);
  assert.equal(host.written.filter(({ spec }) => spec.record === 'resource-usage').length, 1, '旧快照还在');
});

test('回执与好友镜像的翻页没有 50 页的硬上限：55 页、游标正常推进的数据集完整读完并换上新快照，receiptsIncomplete 保持 false', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now), pages = 55;
  const host = fake({ state, usage: [bucket(at)], records: Array.from({ length: pages }, (_, i) => ({ ...receiptOf(FRIEND, { id: `m${i}/${dayOf(slotAt)}`, input: 1 }), local: false })) });
  host.receiptPageSize = 1;   // 一页一条：55 条就是 55 页
  host.pageSize = 1;
  host.receipts = Array.from({ length: pages }, (_, i) => receiptOf(GUEST, { id: `l${i}/${dayOf(slotAt)}`, input: 2 }));
  activate(host.coda);
  await host.boot();
  assert.equal(host.receiptReads.length, pages, '本地回执读了 55 页');
  assert.equal(host.calls.filter(([, op, input]) => op === 'records' && input.kind === RU && input.author === FRIEND).length, pages, '好友镜像的回执也读了 55 页');
  assert.equal(host.state().receiptsIncomplete, false);
  assert.equal(host.written.filter(({ spec }) => spec.record === 'resource-usage').length, pages, '本地快照完整');
  assert.equal(host.mirrored().filter(spec => spec.kind === RU).length, pages, '镜像快照完整');
  const summary = receiptsOnly(host);
  assert.deepEqual([summary.board.entries.find(entry => entry.author === GUEST).totalTokens, summary.board.entries.find(entry => entry.author === FRIEND).totalTokens], [2 * pages, pages]);
  // 数据集又长了一页：照样读到末页、换上新快照。
  host.receipts.push(receiptOf(GUEST, { id: `l${pages}/${dayOf(slotAt)}`, input: 2 }));
  await host.sync();
  assert.equal(host.written.filter(({ spec }) => spec.record === 'resource-usage').length, pages + 1);
  assert.equal(host.state().receiptsIncomplete, false);
});

test('启动恢复：目录里没有 audience 的旧回执（含镜像）恢复时丢掉，首次刷新失败也不上榜；带 ["public"] 的照旧恢复', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now), { audience, ...bare } = receiptOf(GUEST, { input: 5 });
  const mirrorSpec = (author, extra) => ({ record: 'mirror', author, kind: RU, id: `m/${dayOf(slotAt)}`, version: 1, sig: 'aa', body: bare.body, ...extra });
  const previous = [
    { key: 'receipt/old', spec: { record: 'resource-usage', ...bare } },
    { key: 'receipt/new', spec: { record: 'resource-usage', ...bare, id: `new/${dayOf(slotAt)}`, audience: ['public'] } },
    { key: 'receipt/targeted', spec: { record: 'resource-usage', ...bare, id: `t/${dayOf(slotAt)}`, audience: [AUTHOR] } },
    { key: 'mirror/old', spec: mirrorSpec(FRIEND) }, { key: 'mirror/new', spec: mirrorSpec(FRIEND, { id: `n/${dayOf(slotAt)}`, audience: ['public'] }) }];
  const host = fake({ state, usage: [bucket(at)], previous });
  host.receipts = Object.assign(new Error('瞬时失败'), { code: 'internal' });
  host.recordsError = new Error('网关读不到');
  activate(host.coda);
  await host.boot();
  assert.deepEqual(host.written.filter(({ spec }) => spec.record === 'resource-usage').map(({ spec }) => spec.id.split('/')[0]), ['new']);
  assert.deepEqual(host.mirrored().filter(spec => spec.kind === RU).map(spec => spec.id.split('/')[0]), ['n']);
});

test('读取抛错沿用旧快照时（本地 receipts、好友镜像各自）receiptsIncomplete 为 true，下一次完整读完清除', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now);
  const host = fake({ state, usage: [bucket(at)], records: [{ ...receiptOf(FRIEND, { input: 50 }), local: false }] });
  host.receipts = [receiptOf(GUEST, { input: 5 })];
  activate(host.coda);
  await host.boot();
  assert.equal(host.state().receiptsIncomplete, false);
  const good = host.receipts;
  host.receipts = Object.assign(new Error('瞬时失败'), { code: 'internal' });
  await host.sync();
  assert.equal(host.state().receiptsIncomplete, true, '本地读抛错');
  assert.equal(host.written.filter(({ spec }) => spec.record === 'resource-usage').length, 1, '旧快照留着');
  host.receipts = good;
  await host.sync();
  assert.equal(host.state().receiptsIncomplete, false);
  host.recordsError = new Error('网关读不到');
  await host.sync();
  assert.equal(host.state().receiptsIncomplete, true, '镜像读抛错');
  assert.equal(host.mirrored().filter(spec => spec.kind === RU).length, 1, '旧镜像留着');
  host.recordsError = null;
  await host.sync();
  assert.equal(host.state().receiptsIncomplete, false);
});

test('回执的字节上限：带 audience 的 coda/resource-usage 放宽到 63 KiB（62～63 KiB 的合法回执照常入榜），再大的滤掉并标成没读全；本地与镜像两条路径一致', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now);
  const sized = (author, target) => {
    for (let n = 1; ; n++) {
      const base = receiptOf(author), body = { ...base.body, items: Array.from({ length: n }, (_, i) => ({ ...base.body.items[0], app: `a${i}`.padEnd(200, 'x') })) };
      const rec = { ...base, body };
      if (Buffer.byteLength(JSON.stringify({ record: 'resource-usage', ...rec })) >= target) return rec;
    }
  };
  const run = async target => {
    const host = fake({ state: mkdir(t), usage: [bucket(at)], records: [{ ...sized(FRIEND, target), local: false }] });
    host.receipts = [sized(GUEST, target)];
    activate(host.coda);
    await host.boot();
    return { local: host.written.filter(({ spec }) => spec.record === 'resource-usage').length, mirror: host.mirrored().filter(spec => spec.kind === RU).length, incomplete: host.state().receiptsIncomplete };
  };
  assert.deepEqual(await run(62.5 * 1024), { local: 1, mirror: 1, incomplete: false }, '比旧的 62 KiB 大、不到 63 KiB：入榜');
  deactivate();
  assert.deepEqual(await run(63.6 * 1024), { local: 0, mirror: 0, incomplete: true }, '超过 63 KiB：滤掉，并标成没读全');
});

test('离线补算只作用于与快照匹配的本机桶，重建月块和曲线不会重复增加', async t => {
  freeze(t);
  const state = mkdir(t), sourceId = 'machine-1', start = startOfBucket(now) - 3600000;
  const row = { start, agent: 'kimi', asked: 'kimi-code/k3.1-pro', served: null, service: null,
    person: AUTHOR, turns: 2, reportedTurns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  writeFileSync(join(state, 'source.json'), JSON.stringify({ source: 'machine', sourceId, legacy: [] }));
  const recovered = { ...row, before: { ...row }, recovered: 2, input: 10, output: 5, cacheRead: 100, cacheWrite: 1 };
  const save = (buckets, id = sourceId) => writeFileSync(join(state, 'recovered.json'), JSON.stringify({ sourceId: id, buckets }));
  save([recovered]);
  const host = fake({ state, usage: [row] });
  activate(host.coda);
  await host.boot();
  const total = () => host.summary(start - 86400000, now + 1).mine.totalTokens;
  assert.equal(total(), 116);
  await host.curve();
  await host.sync();
  assert.equal(total(), 116);
  assert.equal(row.input, 0);
  for (const mismatch of [{ before: { ...row, turns: 3 } }, { recovered: 3 }, { person: FRIEND }, { service: 'other' }, { served: 'other' }, { agent: 'other' },
    { model: 'old' }, { asked: 'other' }, { start: start + 600000 }, { input: -1 }, { output: Number.MAX_SAFE_INTEGER }]) {
    save([{ ...recovered, ...mismatch }]);
    await host.sync();
    assert.equal(total(), 0);
  }
  save([recovered], 'other');
  await host.sync();
  assert.equal(total(), 0);
  save([recovered, recovered]);
  await host.sync();
  assert.equal(total(), 0);
  save([recovered]);
  row.reportedTurns = 1;
  await host.sync();
  assert.equal(total(), 0);
  row.input = 32;
  await host.sync();
  assert.equal(total(), 32);
});

test('GPT‑6.3 Astra：旧缓存按型号补内置价，在线更新后同一批历史用量重新计价', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now) - 3600000, model = 'gpt-6.3-astra';
  const old = { 'gpt-6.2-astra': [1, 2, 3, 4] };
  cacheAt(state, now, old);
  const host = fake({ state, usage: [named(at, model), named(at, 'gpt-6.2-astra')] });
  const records = () => host.written.map(item => item.spec).filter(spec => spec.record === 'prices');
  const cost = () => summarize(host.written.map(({ spec }) => ({ owner: 'me', location: 'Mac', local: true, spec })),
    { from: at - 3600000, to: Date.now() + 1, prices: mergePrices(records()) }).mine;
  activate(host.coda);
  await host.boot();
  assert.equal(host.fetches.length, 0);
  assert.deepEqual(pricesOf(host).models, old);
  assert.deepEqual(records().find(r => r.source === 'builtin')?.models, { [model]: [8, 40, 0.4, 10] });
  assert.deepEqual(JSON.parse(readFileSync(join(state, 'prices.json'))).table, old);
  assert.equal(cost().unpricedTokens, 0);
  assert.equal(cost().cost.toFixed(6), '0.000654');
  host.litellm = { [model]: { litellm_provider: 'openai', mode: 'chat', input_cost_per_token: 7e-6, output_cost_per_token: 35e-6 },
    'gpt-6.2-astra': { litellm_provider: 'openai', mode: 'chat', input_cost_per_token: 1e-6, output_cost_per_token: 2e-6,
      cache_read_input_token_cost: 3e-6, cache_creation_input_token_cost: 4e-6 } };
  mock.timers.tick(86400000);
  await host.sync();
  assert.deepEqual(pricesOf(host).models[model], [7, 35, 0, 0]);
  assert.equal(records().some(r => r.source === 'builtin'), false);
  assert.equal(cost().totalTokens, 232);
  assert.equal(cost().cost.toFixed(6), '0.000569');
});

test('补算文件损坏或读取出错时保留已发布曲线与归档，仅移走文件才恢复原始计数', async t => {
  freeze(t);
  const state = mkdir(t), sourceId = 'machine-1', start = startOfBucket(now) - 3600000;
  const row = { start, agent: 'kimi', asked: 'kimi-code/k3.1-pro', served: null, service: null,
    person: AUTHOR, turns: 1, reportedTurns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const file = join(state, 'recovered.json');
  const valid = JSON.stringify({ sourceId, buckets: [{ ...row, before: row, recovered: 1, input: 123 }] });
  writeFileSync(join(state, 'source.json'), JSON.stringify({ source: 'machine', sourceId, legacy: [] }));
  writeFileSync(file, valid);
  const host = fake({ state, usage: [row] });
  activate(host.coda);
  await host.boot();
  const total = () => host.summary(start - 86400000, now + 1).mine.totalTokens;
  assert.equal(total(), 123);
  const good = structuredClone(host.usageRecords()), published = host.attempts.length;
  for (const bad of ['{', 'null', '{}', JSON.stringify({ sourceId, buckets: [{}] }), null]) {
    if (bad === null) { rmSync(file); mkdirSync(file); } else writeFileSync(file, bad);
    await host.curve();
    assert.equal(host.state().syncState, 'error');
    assert.deepEqual(host.usageRecords(), good);
    await host.sync();
    assert.deepEqual(host.usageRecords(), good);
    assert.equal(host.attempts.length, published);
    assert.equal(host.state().syncState, 'error');
    assert.match(host.state().error, /补算/);
  }
  rmSync(file, { recursive: true });
  writeFileSync(file, valid);
  await host.sync();
  assert.equal(host.state().syncState, 'synced');
  assert.equal(total(), 123);
  rmSync(file);
  await host.sync();
  assert.equal(host.state().syncState, 'synced');
  assert.equal(total(), 0);
});

test('曲线恢复即清除自己的错误，保留完整同步的结果与时间', async t => {
  freeze(t);
  const state = mkdir(t), file = join(state, 'recovered.json');
  const host = fake({ state, usage: [bucket(startOfBucket(now))] });
  activate(host.coda);
  await host.boot();
  const synced = host.status();
  assert.equal(synced.syncState, 'synced');
  const failCurve = async () => {
    writeFileSync(file, '{');
    await host.curve();
    assert.equal(host.state().syncState, 'error');
    rmSync(file);
  };
  await failCurve();
  assert.match(host.state().error, /补算/);
  mock.timers.tick(CURVE_INTERVAL_MS);
  await host.curve();
  assert.deepEqual(host.status(), synced);

  host.publishError = new Error('发布中断');
  await host.sync();
  const failed = host.status();
  assert.match(failed.lastError, /发布中断/);
  await failCurve();
  assert.match(host.state().error, /发布中断/);
  assert.match(host.state().error, /补算/);
  await host.curve();
  assert.deepEqual(host.status(), failed);

  host.publishError = null;
  await failCurve();
  await host.sync();
  assert.equal(host.state().syncState, 'synced');
  assert.equal(host.state().error, null);
});

test('曲线和完整同步遇到同一补算错误只显示一次，曲线恢复后仍保留完整同步错误', async t => {
  freeze(t);
  const state = mkdir(t), file = join(state, 'recovered.json');
  const host = fake({ state, usage: [bucket(startOfBucket(now))] });
  activate(host.coda);
  await host.boot();
  writeFileSync(file, '{');
  await host.sync();
  const error = host.state().error;
  assert.match(error, /补算/);
  await host.curve();
  assert.equal(host.state().error, error);
  rmSync(file);
  await host.curve();
  assert.equal(host.state().error, error);
  await host.sync();
  assert.equal(host.state().error, null);
});

// ——— 本机记账：访客与插件自报按提供方的账本计入 ———

const appBucketOf = (start, input, person = '', app = 'eggclaw-label') => ({ start, person, agent: '', app, service: 'coda://openai-responses/11111111-2222-3333-4444-555555555555', asked: 'gpt-5', served: null, input, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0, reportedTurns: 0 });
const meteredOf = host => host.written.filter(({ spec }) => spec.record === 'metered').map(({ spec }) => spec);

test('本机记账：访客的 Agent 轮次与插件自报（scope: app，宿主声明 bucketScope 才读）写进本机目录、不发布；机主发布的记录与没有访客时逐字相同', async t => {
  freeze(t);
  const at = startOfBucket(now), own = [bucket(at)];
  const plain = fake({ state: mkdir(t), usage: own });
  activate(plain.coda);
  await plain.boot();
  const state = mkdir(t);
  const host = fake({ state, usage: [...own, tagged(at, GUEST)] });
  host.usageCapabilities = { resourceUsage: true, bucketScope: true };
  host.appUsage = [appBucketOf(at, 300), appBucketOf(at, 40, GUEST), appBucketOf(at, 7, AUTHOR, 'magpie')];
  host.plugins = [{ id: 'eggclaw-label', spec: { name: '小蛋标注' } }];
  activate(host.coda);
  await host.boot();
  assert.ok(host.bucketReads.some(input => input.scope === 'app'), '读了插件自报桶');
  assert.deepEqual(host.published.map(({ kind, body }) => [kind, body]), plain.published.map(({ kind, body }) => [kind, body]), '发布给好友的口径不变：不含访客与插件自报');
  assert.deepEqual(host.usageRecords().map(spec => spec.body), plain.usageRecords().map(spec => spec.body), '本机用量记录（机主的行）与之前一致');
  const sourceId = sourceIdOf(state);
  assert.deepEqual(meteredOf(host).map(spec => [spec.body.provider, spec.body.person, spec.author, spec.sourceId]), [[sourceId, null, AUTHOR, sourceId], [sourceId, GUEST, AUTHOR, sourceId]]);
  assert.equal(host.state().provider, sourceId);
  const summary = rankedBy(host);
  const self = summary.board.entries.find(entry => entry.author === AUTHOR), guest = summary.board.entries.find(entry => entry.author === GUEST);
  assert.deepEqual(self.apps.map(app => [app.name, app.totalTokens]), [['magpie', 7], ['小蛋标注', 300]].sort((a, b) => b[1] - a[1]), 'person 为空与是机主的插件自报都记在机主名下');
  assert.equal(guest.totalTokens, 1000 + 40, '访客没签回的也计入');
  assert.deepEqual(guest.apps.map(app => [app.name, app.totalTokens]), [['小蛋标注', 40]]);
  assert.equal(guest.ledger.state, 'unsigned');
});

test('好友用了我的模型：宿主声明 friendScope 才读，写成只在本机目录里的记录；未署名的与好友用的都不改发布给好友的任何一个字节', async t => {
  freeze(t);
  const at = startOfBucket(now), friend = (input, asked = 'gpt-5') => ({ ...appBucketOf(at, input, FRIEND), app: undefined, asked });
  const usedOf = host => host.written.filter(({ spec }) => spec.record === 'friend-use').map(({ spec }) => spec);
  const start = async (setup = () => {}) => {
    const state = mkdir(t);
    writeFileSync(join(state, 'source.json'), JSON.stringify({ source: 'machine', sourceId: 'mac', legacy: [] }));
    const host = fake({ state, usage: [bucket(at), bucket(at - 86_400_000, { turns: 3, reportedTurns: 1 })] });
    host.usageCapabilities = { resourceUsage: true, bucketScope: true };
    host.executions = [];
    host.lendingEntries = [{ id: 'l', local: true, status: { lent: [], borrowed: [] } }];
    setup(host);
    activate(host.coda);
    await host.boot();
    return host;
  };
  const plain = await start();
  assert.ok(!plain.bucketReads.some(input => input.scope === 'friend'), '宿主没声明就不读');
  const host = await start(host => {
    host.usageCapabilities.friendScope = true;
    host.appUsage = [appBucketOf(at, 300, AUTHOR, 'coda')];
    host.friendUsage = [friend(700), friend(20, 'claude-opus-5-5')];
  });
  assert.deepEqual(new Set(kindsOf(host.published)), new Set([dayKind, todayKind, 'coda/token-lending']));
  assert.equal(JSON.stringify(host.published), JSON.stringify(plain.published));
  assert.equal(JSON.stringify(host.usageRecords()), JSON.stringify(plain.usageRecords()));
  assert.deepEqual(host.bucketReads.filter(input => input.scope === 'friend').map(input => 'agent' in input).includes(true), false, '给了 agent 会被拒');
  assert.deepEqual(usedOf(host).map(({ author, sourceId, body }) => [author, sourceId, body.provider, body.person, body.items.map(item => item.model.a)]), [[AUTHOR, 'mac', 'mac', FRIEND, ['claude-opus-5-5', 'gpt-5']]]);
  assert.ok(Object.hasOwn(host.written.find(({ spec }) => spec.record === 'prices').spec.models, 'claude-opus-5-5'), '好友用的型号也查价');
  // 读失败：留着上一份、页脚写明，发布与本机记账照常；恢复后换成新的，宿主降级后清空。
  host.friendUsage = Object.assign(new Error('宿主忙'), { code: 'internal' });
  await host.sync();
  assert.deepEqual([usedOf(host).length, host.state().syncState], [1, 'synced']);
  assert.match(host.state().error, /读不到好友用我模型的用量/);
  host.friendUsage = [friend(900)];
  await host.sync();
  assert.deepEqual([usedOf(host)[0].body.items[0].slots[0][1], host.state().error], [900, null]);
  // 重启后第一次就没读成，用的是目录里的上一份。
  const again = await start(next => {
    next.written = structuredClone(host.written);
    next.usageCapabilities.friendScope = true;
    next.friendUsage = Object.assign(new Error('宿主忙'), { code: 'internal' });
  });
  assert.equal(usedOf(again)[0].body.items[0].slots[0][1], 900);
  again.usageCapabilities = { resourceUsage: true, bucketScope: true };
  await again.sync();
  assert.deepEqual([usedOf(again), again.state().error], [[], null]);
});

test('本机记账：旧宿主（没声明 bucketScope，或 scope 报 invalid_input）跳过插件自报这一路，访客照常计入、不报错、榜单不空', async t => {
  freeze(t);
  const at = startOfBucket(now);
  for (const setup of [host => { host.usageCapabilities = { resourceUsage: true }; }, host => { host.usageCapabilities = { resourceUsage: true, bucketScope: true }; host.appUsage = Object.assign(new Error('scope 不认识'), { code: 'invalid_input' }); }]) {
    const host = fake({ state: mkdir(t), usage: [bucket(at), tagged(at, GUEST)] });
    setup(host);
    if (!(host.appUsage instanceof Error)) host.appUsage = [appBucketOf(at, 300)];
    activate(host.coda);
    await host.boot();
    assert.equal(host.state().error, null);
    assert.equal(host.state().syncState, 'synced');
    const summary = rankedBy(host);
    assert.equal(summary.board.entries.find(entry => entry.author === AUTHOR).totalTokens, 116, '机主的行照旧，没有插件自报');
    assert.equal(summary.board.entries.find(entry => entry.author === GUEST).totalTokens, 1000);
  }
  // 读插件自报遇到别的错：留着上一份本机记账，页脚写原因，机主的用量照常发布、同步状态不变。
  const host = fake({ state: mkdir(t), usage: [bucket(at)] });
  host.usageCapabilities = { resourceUsage: true, bucketScope: true };
  host.appUsage = [appBucketOf(at, 300)];
  activate(host.coda);
  await host.boot();
  host.appUsage = Object.assign(new Error('宿主忙'), { code: 'internal' });
  await host.sync();
  assert.deepEqual(meteredOf(host).map(spec => spec.body.items[0].slots[0][1]), [300]);
  assert.match(host.state().error, /读不到本机记账的用量/);
  assert.equal(host.state().syncState, 'synced');
  assert.deepEqual(kindsOf(host.published), [dayKind, todayKind]);
  host.appUsage = [appBucketOf(at, 50)];
  await host.sync();
  assert.equal(host.state().error, null, '重算成功就清掉');
});

test('本机记账：插件桶读取失败不挡好友发布与旧来源撤回，发布状态照常 synced', async t => {
  freeze(t);
  const state = mkdir(t), at = startOfBucket(now), old = '11111111-2222-3333-4444-555555555555';
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, 'source.json'), JSON.stringify({ sourceId: old }));
  const records = [{ author: AUTHOR, kind: todayKind, id: old, version: 1, local: false, body: buildTodayBody([bucket(at)], { now }) }];
  const host = fake({ state, usage: [bucket(at)], records });
  host.machine = 'machine-1';
  host.usageCapabilities = { resourceUsage: true, bucketScope: true };
  host.appUsage = Object.assign(new Error('宿主忙'), { code: 'internal' });
  activate(host.coda);
  await host.boot();
  assert.deepEqual(host.published.map(p => p.id), [`machine-1/${monthOf(at)}`, 'machine-1']);
  assert.deepEqual(retracts(host), [[todayKind, old]], '旧来源照常撤回');
  assert.equal(host.state().syncState, 'synced');
  assert.equal(host.state().lastSyncAt, now);
  assert.match(host.state().error, /读不到本机记账的用量/);
});

test('本机记账：服务写成对象地址——只按同一 UUID 认接口；目录读不到又没见过的这一轮不计入并写明，目录恢复后补上，见过的重启后仍认得', async t => {
  freeze(t);
  const at = startOfBucket(now), slot = Math.floor(at / 1_800_000) * 1_800_000, uuid = '11111111-2222-3333-4444-555555555555', service = `coda://coda.model/source/${uuid}`;
  const provider = '22222222-3333-4444-5555-666666666666', receipt = receiptOf(GUEST, { id: `${provider}/${dayOf(slot)}` });
  receipt.body = { ...receipt.body, day: dayOf(slot), items: [{ ...receipt.body.items[0], app: '', slots: [[slot, 1000, 0, 0, 0]] }] };
  const failing = async () => { throw new Error('目录读不到'); };
  const state = mkdir(t);
  const open = ({ usage, receipts, state }) => {
    writeFileSync(join(state, 'source.json'), JSON.stringify({ sourceId: provider }));
    const host = fake({ state, usage });
    host.receipts = receipts;
    host.coda.modelServices = { listPhysical: failing };
    activate(host.coda);
    return host;
  };
  const guestOf = host => rankedBy(host).board.entries.find(entry => entry.author === GUEST);
  const modelsIn = host => meteredOf(host).flatMap(spec => spec.body.items.map(item => [item.model.a, item.model.i]));
  const signed = tagged(at, GUEST, { service }), unsigned = tagged(at, GUEST, { service, asked: 'gpt-5-mini', input: 300 });

  const host = open({ usage: [signed, unsigned], receipts: [receipt], state });
  await host.boot();
  assert.deepEqual(modelsIn(host), [], '有回执也不拿它猜');
  assert.match(host.state().error, /有 2 条访客用量暂时查不到模型服务的接口/);
  assert.equal(host.state().syncState, 'synced');
  assert.ok(!JSON.stringify(host.written).includes(uuid));
  host.coda.modelServices.listPhysical = async () => [{ kind: 'openai-responses', id: uuid }];
  await host.sync();
  const settled = { meteredTokens: 1300, signedTokens: 1000, unsignedTokens: 300, mismatch: 0, state: 'partial' };
  assert.deepEqual(guestOf(host).ledger, settled, '认出接口后补上，这时才算未签');
  assert.equal(host.state().error, null);
  host.coda.modelServices.listPhysical = failing;
  await host.sync();
  assert.deepEqual([guestOf(host).ledger, host.state().error], [settled, null], '目录又读不到：按见过的服务认');
  deactivate();

  const restarted = open({ usage: [signed, unsigned], receipts: [receipt], state });
  await restarted.boot();
  assert.deepEqual([guestOf(restarted).ledger, restarted.state().error], [settled, null], '重启后目录仍读不到：按存下的服务认');
  assert.ok(!JSON.stringify(restarted.written).includes(uuid));
  deactivate();

  // 没读到过目录，但同一 UUID 的旧址行说过接口：照它认。
  const named = open({ usage: [{ ...unsigned, service: `coda://openai-responses/${uuid}` }, signed], receipts: [receipt], state: mkdir(t) });
  await named.boot();
  assert.deepEqual([guestOf(named).ledger, named.state().error], [settled, null]);
});

test('本机记账：认出的服务第一次没存下——磁盘恢复后映射没变也补写，重启后目录仍读不到照样认得', async t => {
  freeze(t);
  const at = startOfBucket(now), uuid = '11111111-2222-3333-4444-555555555555', state = mkdir(t), file = join(state, 'services.json');
  const open = listPhysical => {
    const host = fake({ state, usage: [tagged(at, GUEST, { service: `coda://coda.model/source/${uuid}` })] });
    host.coda.modelServices = { listPhysical };
    activate(host.coda);
    return host;
  };
  const interfaces = host => meteredOf(host).flatMap(spec => spec.body.items.map(item => item.model.i));
  mkdirSync(file, { recursive: true });   // 占住文件名：写不进去
  const host = open(async () => [{ kind: 'openai-responses', id: uuid }]);
  await host.boot();
  assert.deepEqual(interfaces(host), ['openai-responses'], '存不下不影响这一轮');
  assert.throws(() => readFileSync(file), { code: 'EISDIR' });
  rmSync(file, { recursive: true });
  await host.sync();
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { [uuid]: `coda://openai-responses/${uuid}` });
  deactivate();
  const restarted = open(async () => { throw new Error('目录读不到'); });
  await restarted.boot();
  assert.deepEqual([interfaces(restarted), restarted.state().error], [['openai-responses'], null]);
});

test('本机记账：目录读不到，同访客同槽同型号有两个新址服务而只有一张回执——不并进回执的接口，没核验过的 UUID 留作未决，目录恢复后各归各的接口', async t => {
  freeze(t);
  const at = startOfBucket(now), slot = Math.floor(at / 1_800_000) * 1_800_000, [one, two] = ['11111111-2222-3333-4444-555555555555', '99999999-8888-7777-6666-555555555555'];
  const provider = '22222222-3333-4444-5555-666666666666', receipt = receiptOf(GUEST, { id: `${provider}/${dayOf(slot)}` });
  receipt.body = { ...receipt.body, day: dayOf(slot), items: [{ app: '', model: { a: 'gpt-5', i: 'anthropic-messages' }, slots: [[slot, 300, 0, 0, 0]] }] };
  const state = mkdir(t);
  writeFileSync(join(state, 'source.json'), JSON.stringify({ sourceId: provider }));
  const host = fake({ state, usage: [[one, 300], [two, 100]].map(([id, input]) => tagged(at, GUEST, { service: `coda://coda.model/source/${id}`, input })) });
  host.receipts = [receipt];
  let listed = null;
  host.coda.modelServices = { listPhysical: async () => { if (!listed) throw new Error('目录读不到'); return listed; } };
  const cells = () => meteredOf(host).flatMap(spec => spec.body.items.map(item => [item.model.i, item.slots[0][1]]));
  const ledger = () => rankedBy(host).board.entries.find(entry => entry.author === GUEST).ledger;
  activate(host.coda);
  await host.boot();
  await host.sync();   // 回执已读进来，仍不拿它认接口
  assert.deepEqual(cells(), []);
  assert.match(host.state().error, /有 2 条访客用量暂时查不到模型服务的接口/);
  // 只核验了其中一个：它照实对上回执，另一个仍未决，不混成 400。
  listed = [{ kind: 'anthropic-messages', id: one }];
  await host.sync();
  listed = null;
  await host.sync();
  assert.deepEqual(cells(), [['anthropic-messages', 300]]);
  assert.deepEqual(ledger(), { meteredTokens: 300, signedTokens: 300, unsignedTokens: 0, mismatch: 0, state: 'signed' });
  assert.match(host.state().error, /有 1 条访客用量/);
  listed = [{ kind: 'anthropic-messages', id: one }, { kind: 'openai-responses', id: two }];
  await host.sync();
  assert.deepEqual(cells(), [['anthropic-messages', 300], ['openai-responses', 100]]);
  assert.deepEqual(ledger(), { meteredTokens: 400, signedTokens: 300, unsignedTokens: 100, mismatch: 0, state: 'partial' });
  assert.equal(host.state().error, null);
});

test('本机记账：历史回填按归档窗口用宿主已落库的桶重算，每次整份替换，旧口径不叠加', async t => {
  freeze(t);
  const at = startOfBucket(now), old = Date.UTC(2026, 1, 3, 4), stale = Date.UTC(2025, 11, 1);
  const host = fake({ state: mkdir(t), usage: [bucket(at), tagged(at, GUEST), tagged(old, GUEST, { input: 20 }), tagged(stale, GUEST, { input: 99 })] });
  activate(host.coda);
  await host.boot();
  assert.deepEqual(meteredOf(host).map(spec => [spec.body.day, spec.body.items[0].slots.reduce((sum, slot) => sum + slot[1], 0)]), [['2026-02-03', 20], [dayOf(at), 1000]], '归档窗口（32 天前所在月初起）里的都补上，更早的不算');
  host.usage = [bucket(at), tagged(at, GUEST, { input: 600 })];
  await host.sync();
  assert.deepEqual(meteredOf(host).map(spec => [spec.body.day, spec.body.items[0].slots[0][1]]), [[dayOf(at), 600]], '重算后整份换掉，不和上一份相加');
});

// ——— 实时 ———

// 经模块登记的流看：`frames` 是收到的帧，`leave()` 走开。
async function visit(host, name, { input = {}, caller = {} } = {}) {
  const ctrl = new AbortController(), response = await host.streams.get(name)(new Request('http://x/'), { input, caller, signal: ctrl.signal }), frames = [], seen = { status: response.status, frames, ended: false, leave: () => ctrl.abort() };
  if (response.status === 200) (async () => { for await (const frame of readFrames(response.body)) frames.push(frame); })().catch(() => {}).finally(() => { seen.ended = true; });
  return seen;
}
const comes = async done => { for (let i = 0; i < 300 && !done(); i++) await new Promise(resolve => realSetTimeout(resolve, 10)); assert.ok(done(), '没等到'); };
const READY = { type: 'ready' };
const visitor = author => ({ friend: { author, machine: 'key', bindingAuthor: author ?? FRIEND, channel: 'node:n1', scope: 's' } });

test('好友来看实时用量：作者为空（证书过期）、不在好友名单里的都是 403；名单里的看得到，不再是好友了就断', async t => {
  freeze(t);
  const host = fake({ state: mkdir(t), usage: [bucket(startOfBucket(now))] });
  host.machine = 'machine-1';
  host.live = { buckets: [{ ...bucket(startOfBucket(now)), person: AUTHOR, service: null, asked: 'opus', served: null, model: null }], sessions: [] };
  activate(host.coda);
  assert.equal((await visit(host, 'shared', { caller: visitor(FRIEND) })).status, 403, '还没同步过，不知道谁是好友');
  await host.boot();
  for (const author of [null, `ed25519:${'c'.repeat(64)}`, AUTHOR]) assert.equal((await visit(host, 'shared', { caller: visitor(author) })).status, 403);
  assert.equal((await visit(host, 'shared')).status, 403, '不是好友来访');
  assert.equal(host.liveOpen, 0, '拒绝的不算有人在看');
  const seen = await visit(host, 'shared', { caller: visitor(FRIEND) });
  await comes(() => seen.frames.length);
  assert.deepEqual([seen.frames[0].author, seen.frames[0].sourceId], [AUTHOR, 'machine-1']);
  host.friends = [];
  await host.friendsChanged();
  await host.debounced();
  await comes(() => seen.ended && !host.liveOpen);
});

test('发布的当天曲线带上好友可以拨的这台（state 记录的 ID 与本机的机器钥匙），目录里的那份不带；没有 Accord 就不带', async t => {
  freeze(t);
  const host = fake({ state: mkdir(t), usage: [bucket(startOfBucket(now))] });
  host.machine = 'machine-1';
  const latest = () => host.published.filter(item => item.kind === todayKind).at(-1).body;
  activate(host.coda);
  await host.boot();
  assert.ok(!('live' in latest()));
  host.accord = { spec: { author: AUTHOR }, status: { certificate: { key: 'ed25519:machine', root: AUTHOR } } };
  await host.sync();
  assert.deepEqual(latest().live, { id: 'id-state', machine: 'ed25519:machine' });
  assert.ok(readTodayRecord({ id: 'machine-1', body: latest() }));
  assert.ok(!('live' in host.usageRecords().find(spec => spec.kind === todayKind).body));
});

test('全新安装、已经绑了身份：第一轮同步发布的当天曲线就带上好友可以拨的这台，之后没有再补发', async t => {
  freeze(t);
  const host = fake({ state: mkdir(t), usage: [bucket(startOfBucket(now))] });
  host.machine = 'machine-1';
  host.accord = { spec: { author: AUTHOR }, status: { certificate: { key: 'ed25519:machine', root: AUTHOR } } };
  activate(host.coda);
  await host.boot();
  const sent = host.published.filter(item => item.kind === todayKind);
  assert.deepEqual(sent.map(item => item.body.live), [{ id: 'id-state', machine: 'ed25519:machine' }]);
  assert.equal(host.status().syncState, 'synced');
});

for (const [what, text] of [['能解析、内容不对', null], ['解析不了', '{']]) test(`补算文件坏了（${what}）：看着榜单的流不断，没有异常漏出去，这台没有实时，目录里的记录照旧；同样的错只记一次，文件好了就有`, async t => {
  freeze(t);
  const state = mkdir(t), host = fake({ state, usage: [bucket(startOfBucket(now))] }), file = join(state, 'recovered.json'), leaked = [], said = [];
  const leak = error => leaked.push(error);
  process.on('uncaughtException', leak).on('unhandledRejection', leak);
  t.after(() => process.off('uncaughtException', leak).off('unhandledRejection', leak));
  host.machine = 'machine-1';
  host.live = { buckets: [{ ...bucket(startOfBucket(now)), person: AUTHOR, service: null, asked: 'opus', served: null, model: null }], sessions: [] };
  activate(host.coda);
  await host.boot();
  const today = () => host.usageRecords().find(spec => spec.kind === todayKind), before = today();
  writeFileSync(file, text ?? JSON.stringify({ sourceId: 'machine-1', buckets: [{}] }));
  t.mock.method(console, 'error', (...parts) => said.push(parts.join('')));
  const seen = await visit(host, 'live');
  await comes(() => said.length || leaked.length);
  // 又来几帧、又重看几遍：还是算不出来。
  for (let i = 0; i < 3; i++) {
    host.liveSend({ type: 'session', at: now, key: 1, person: AUTHOR, agent: 'claude', model: 'opus', running: true, said: { at: now, usage: { asked: 'opus', inputTokens: 5 + i } } });
    await host.friendsChanged(); await host.debounced();
    await new Promise(resolve => realSetTimeout(resolve, 250));
  }
  assert.deepEqual([leaked, seen.frames, seen.ended, host.liveOpen], [[], [READY], false, 1]);
  assert.equal(said.filter(line => line.includes('补算')).length, 1, said.join('\n'));
  assert.deepEqual(today(), before);
  rmSync(file);
  await host.friendsChanged(); await host.debounced();
  await comes(() => seen.frames.length > 1);
  assert.deepEqual(seen.frames[1].running, { opus: 1 });
  seen.leave();
});

test('实时里先冒出来的新型号：价格记录补写一次，不等下一分钟；走了以后后端的流关掉，也不再写', async t => {
  freeze(t);
  const host = fake({ state: mkdir(t), usage: [bucket(startOfBucket(now))] });
  host.machine = 'machine-1';
  host.live = { buckets: [], sessions: [{ key: 1, person: AUTHOR, agent: 'claude', model: 'claude-opus-5-5', running: true, said: { at: now, usage: { asked: 'claude-opus-5-5', inputTokens: 5 } } }] };
  activate(host.coda);
  await host.boot();
  const before = host.replaces, priced = () => host.written.some(({ spec }) => spec.record === 'prices' && 'claude-opus-5-5' in spec.models);
  assert.ok(!priced());
  const seen = await visit(host, 'live');
  await comes(priced);
  assert.equal(host.replaces, before + 1);
  assert.deepEqual(seen.frames[0].running, { 'claude-opus-5-5': 1 });
  seen.leave();
  await comes(() => !host.liveOpen);
});

test('本机第一份实时不等同型号映射现查：查询挂着不回也照样算，用的是目录那边最近查到的名字', async t => {
  freeze(t);
  const row = { ...viaMagpie(startOfBucket(now), 'group/ds-flash'), person: AUTHOR, served: null, model: null };
  const host = fake({ state: mkdir(t), usage: [row] });
  host.machine = 'machine-1';
  host.live = { buckets: [row], sessions: [] };
  host.sameNames = { 'group/ds-flash': 'first-name' };
  activate(host.coda);
  await host.boot();
  host.sameNames = { 'group/ds-flash': 'deepseek-v4.1-flash' };
  await host.curve();   // 每分钟重算曲线时又查了一次
  const { query } = host.coda, asked = [];
  host.coda.query = (ref, ...rest) => (ref.kind === SAME ? (asked.push(ref), new Promise(() => {})) : query(ref, ...rest));
  const seen = await visit(host, 'live');
  await comes(() => seen.frames.length > 1);
  assert.deepEqual(seen.frames.map(frame => frame.type), ['source', 'ready']);
  const { sourceId, body } = seen.frames[0];
  assert.deepEqual(readTodayRecord({ id: sourceId, body }).slots.flatMap(slot => slot.rows.map(modelName)), ['deepseek-v4.1-flash']);
  assert.deepEqual(asked, []);
  seen.leave();
});

test('目录那边还没查过映射、第一份实时就有要套映射的行：查询挂着也先发，按请求的型号名；查到了换成映射的名字，总数不变，只查一次', async t => {
  freeze(t);
  const plain = { ...bucket(startOfBucket(now)), person: AUTHOR }, row = { ...viaMagpie(startOfBucket(now), 'group/ds-flash'), person: AUTHOR, served: null, model: null };
  const host = fake({ state: mkdir(t), usage: [plain] });
  host.machine = 'machine-1';
  host.live = { buckets: [plain, row], sessions: [] };
  host.sameNames = { 'group/ds-flash': 'deepseek-v4.1-flash' };
  activate(host.coda);
  await host.boot();
  await host.curve();
  assert.equal(host.sameReads, 0, '目录里没有要套映射的行');
  let answer;
  const { query } = host.coda, held = new Promise(resolve => { answer = resolve; });
  host.coda.query = async (ref, ...rest) => { if (ref.kind === SAME) await held; return query(ref, ...rest); };
  const seen = await visit(host, 'live'), mapped = ({ sourceId, body }) => readTodayRecord({ id: sourceId, body }).slots.flatMap(slot => slot.rows.map(modelName)).sort();
  await comes(() => seen.frames.length > 1);
  assert.deepEqual(seen.frames.map(frame => frame.type), ['source', 'ready'], '等了映射查询');
  assert.deepEqual(mapped(seen.frames[0]), ['group/ds-flash', 'opus']);
  const total = shownTotal(seen);
  answer();
  await comes(() => seen.frames.length > 2);
  assert.deepEqual(mapped(applyFrame(seen.frames[0], seen.frames[2])), ['deepseek-v4.1-flash', 'opus']);
  assert.deepEqual([shownTotal(seen), host.sameReads], [total, 1]);
  seen.leave();
});

test('老后端没有实时流：页面开着也不报错，目录里的记录照常', async t => {
  freeze(t);
  const host = fake({ state: mkdir(t), usage: [bucket(startOfBucket(now))] });
  host.machine = 'machine-1';
  activate(host.coda);
  await host.boot();
  const seen = await visit(host, 'live');
  await host.curve();
  assert.deepEqual([seen.status, seen.frames, seen.ended, host.status().lastError], [200, [READY], false, null]);
  seen.leave();
});

// 看的人此刻手里各份来源加起来的总 Token。
function shownTotal({ frames }) {
  const sources = new Map();
  for (const frame of frames) if (frame.type === 'gone') sources.delete(sourceKey(frame)); else if (frame.type === 'source') sources.set(sourceKey(frame), applyFrame(sources.get(sourceKey(frame)), frame));
  return [...sources.values()].reduce((sum, { sourceId, body }) => sum + slotsTotal({ id: sourceId, body }), 0);
}
// 机主带 person 的一行（116 个 Token）在后端实时流里；`say(n)` 是一个会话又用了 n 个、还没入账。
function owned(t) {
  const host = fake({ state: mkdir(t), usage: [tagged(startOfBucket(now), AUTHOR)] });
  host.machine = 'machine-1';
  host.live = { buckets: [{ ...bucket(startOfBucket(now)), person: AUTHOR, service: null, asked: 'opus', served: null, model: null }], sessions: [] };
  const say = n => host.liveSend({ type: 'session', at: now, key: 1, person: AUTHOR, agent: 'claude', model: 'opus', running: true, said: { at: now, usage: { asked: 'opus', inputTokens: n } } });
  return { host, say };
}

test('看着榜单时好友网关变成还没就绪（插件重启、好友插件没起来）：机主沿用上次知道的，自己和好友看到的数照常涨，不掉成 0、不撤走', async t => {
  freeze(t);
  const { host, say } = owned(t);
  activate(host.coda);
  await host.boot();
  const mine = await visit(host, 'live'), theirs = await visit(host, 'shared', { caller: visitor(FRIEND) });
  const both = async total => {
    await comes(() => shownTotal(mine) === total && shownTotal(theirs) === total).catch(() => {});
    assert.deepEqual([shownTotal(mine), shownTotal(theirs)], [total, total], '[自己页面, 好友] 看到的总数');
    assert.ok([mine, theirs].every(seen => seen.frames.every(frame => frame.type !== 'gone')), '中途撤走过');
  };
  await both(116);
  host.listError = gone('service_unavailable');
  await host.curve();
  say(5);
  await both(121);
  // 下一次读网关还没回来的这段，也不当它读到了。
  const { list } = host.coda;
  let answer;
  host.coda.list = async (kind, ...rest) => { if (kind === SOCIAL) await new Promise(resolve => { answer = resolve; }); return list(kind, ...rest); };
  await host.curve();
  say(9);
  await both(125);
  host.coda.list = list;
  host.listError = null;
  answer();
  await host.settle();
  say(20);
  await both(136);
  mine.leave();
  theirs.leave();
});

test('刚启动时好友网关就还没就绪：还不知道机主是谁，不接后端、不发来源；读到以后才发，数是对的', async t => {
  freeze(t);
  const { host } = owned(t);
  host.listError = gone('service_unavailable');
  activate(host.coda);
  await host.boot();
  const seen = await visit(host, 'live');
  await new Promise(resolve => realSetTimeout(resolve, 500));
  assert.deepEqual([seen.frames, host.liveOpen], [[READY], 0]);
  host.listError = null;
  await host.sync();
  await comes(() => shownTotal(seen) === 116);
  assert.equal(seen.frames[1].author, AUTHOR);
  seen.leave();
});
