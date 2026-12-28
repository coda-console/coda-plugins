// model-router 测试的共用件：假的 coda.modelServices、本地假上游、按「叶子编号」造叶子与策略。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { createMockCoda, TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { pluginDir } from '../plugin.mjs';

export const manifest = JSON.parse(readFileSync(join(pluginDir('model-router'), 'package.json'), 'utf8'));
export const MACHINE_ID = 'machine-aaaa';
export const leafId = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

export function leaf(n, url, { kind = 'openai-completions', local = false, offline = false } = {}) {
  return { kind, id: leafId(n), name: `models/s-${n}`, owner: `owner-${n}`, location: `Mac ${n}`, ref: `magpie/openai`, title: `叶子 ${n}`, url, path: '/v1', stamp: '', local, offline, heardAt: null };
}

// tiers: [{ name, cost?, preferLocal?, members: [[叶子编号（或叶子的 UUID，如 Source 记录 ID）, 模型, { pool?, enabled? }?]] }]
export function groups(spec) {
  const out = {};
  for (const [name, { api = 'openai-completions', paidFallback = false, tiers, canonicalModel }] of Object.entries(spec)) {
    out[name] = {
      ...(canonicalModel ? { canonicalModel } : {}), paidFallback,
      apis: { [api]: { tiers: tiers.map(({ name: tier, cost = 'free', preferLocal, members }) => ({
        name: tier, cost, ...(preferLocal === undefined ? {} : { preferLocal }),
        members: members.map(([n, model, extra = {}]) => ({ leafId: typeof n === 'string' ? n : leafId(n), model, enabled: true, ...extra })),
      })) } },
    };
  }
  return out;
}
export const snapshot = (generation, editor, spec) => ({ version: { generation, editor }, groups: groups(spec) });

// 假的 coda.modelServices：`leaves` 是 listPhysical 的回答，`change()` 触发 onPhysicalChanged，`handles` 是登记过的本机服务。
// `provided` 是 provide 给出的全部句柄（服务 UUID 由 id、api、incarnation 派生，同样的三者得同一个）；`refuse` 是一个错误时 provide 当场抛它，
// `reject` 是一个错误时 ready 以它失败；`gate` 给了 ready 就先等它。
export function fakeModelServices(leaves = []) {
  const state = { leaves, listeners: new Set(), handles: [], listCalls: 0, gate: null, fail: false, provided: [], refuse: null, reject: null };
  const apis = { webchat: 'openai-completions', openai: 'openai-completions', responses: 'openai-responses', anthropic: 'anthropic-messages', gemini: 'gemini-generate' };
  const api = {
    // 拉取开始时的叶子表，拉的途中变了也不改：像真实的慢查询那样可能过时。
    async listPhysical() { state.listCalls++; if (state.fail) throw new Error('listPhysical 失败'); const listed = structuredClone(state.leaves); await state.gate; return listed; },
    registerLocal(id, entry) {
      const handle = {
        id, api: apis[id], name: `models/l-${id}`, service: `coda://${apis[id]}/${id}`, url: entry.url, revision: entry.revision, updates: [], disposed: false,
        update(next) { this.updates.push(next); Object.assign(this, next); },
        dispose() { this.disposed = true; },
      };
      state.handles.push(handle);
      return handle;
    },
    provide(id, entry) {
      if (state.refuse) throw state.refuse;
      const hex = createHash('sha256').update(`${id}\0${entry.api}\0${entry.incarnation}`).digest('hex');
      const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
      const reject = state.reject;
      const handle = {
        id, api: entry.api, name: `models/s-${id}`, service: state.serviceOf?.(entry.api, uuid) ?? `coda://${entry.api}/${uuid}`, entry: structuredClone(entry), updates: [], disposed: false,
        ready: Promise.resolve(state.gate).then(() => { if (reject) throw reject; }),
        update(next) { this.updates.push(next); },
        async dispose() { this.disposed = true; },
      };
      handle.ready.catch(() => {});
      state.provided.push(handle);
      return handle;
    },
    onPhysicalChanged(fn) { state.listeners.add(fn); return { dispose() { state.listeners.delete(fn); } }; },
  };
  return { state, api, change(next) { if (next) state.leaves = next; for (const fn of [...state.listeners]) fn(); } };
}

// 带假 modelServices 的 mock coda：本机有一条机器记录；`emit` 往策略记录的 watch 里送别台的记录变化（`watchers` 是策略的订阅，`sourceWatchers` 是 Sources 的）；`puts` 数本模块写了几次策略记录。
export function createHarness({ state, leaves = [], records = [], machine = MACHINE_ID, withServices = true } = {}) {
  const host = createMockCoda({
    plugin: { id: 'model-router', state, protocols: manifest.contributes.protocols },
    records: [...(machine ? [{ kind: 'coda/machine@1', id: machine, owner: TEST_OWNER, plugin: 'coda', spec: { name: 'Mac A' } }] : []), ...records],
  });
  const services = fakeModelServices(leaves), watchers = new Set(), sourceWatchers = new Set(), machineWatchers = new Set(), counts = { puts: 0 }, fail = { put: false }, views = new Map();
  const coda = { ...host.coda };
  coda.views = { register(id, provider) { views.set(id, provider); return { dispose() { views.delete(id); } }; } };
  const put = host.coda.put;
  coda.put = async (ref, ...args) => { if (ref.kind === 'model-router/policy@1') { counts.puts++; if (fail.put) throw new Error('put 被拒绝'); } return put(ref, ...args); };
  coda.watch = async (kind, fn, filter) => {
    const inner = await host.coda.watch(kind, fn, filter);
    const entry = { kind, fn }, set = kind === 'model-router/policy@1' ? watchers : kind === 'coda/machine@1' ? machineWatchers : sourceWatchers;
    set.add(entry);
    return { dispose() { set.delete(entry); inner.dispose(); } };
  };
  if (withServices) coda.modelServices = services.api;
  const emit = (spec, { id = 'peer-1', type = 'MODIFIED' } = {}) => {
    for (const { fn } of [...watchers]) fn({ type, id, entry: { owner: 'other', location: 'Other', id, plugin: 'model-router', local: false, spec, status: {}, version: '1' } });
  };
  const own = async () => (await host.coda.list('model-router/policy@1', { scope: 'local' }))[0] ?? null;
  const call = (operation, input) => host.call({ kind: 'model-router/policy@1', id: 'self' }, operation, input);
  // 别的机器发布的 source@1 记录：`add({ id, spec, status?, owner?, location?, offline?, stream?, models? })` 让它出现在 list 与 watch 里（ADDED / MODIFIED / DELETED 各一次通知）；
  // `stream(request, ref)` 是持有机对 direct 流的回答（缺省没有：openStream 抛 service_unavailable，像持有机离线），`models` 是 coda.query 的 models 回答（缺省没有：not_found）。
  // `opened` 记下每次 openStream：{ id, name, method, suffix, search, headers, body }。
  const peerRecords = new Map(), opened = [];
  let peerVersion = 1000;
  const peerTell = (type, id, entry) => { for (const { fn } of [...sourceWatchers]) fn({ type, id, entry: structuredClone(entry) }); };
  const peerEntry = ({ id, spec, status = { machine: 'Mac B', ready: true, refreshedAt: 1 }, owner = 'machine-bbbb', location = 'Mac B', offline }) =>
    ({ owner, location, id, plugin: 'model-router', local: false, spec, status, version: String(++peerVersion), ...(offline === undefined ? {} : { offline }) });
  const peers = {
    opened, records: peerRecords,
    add(record) { const entry = peerEntry(record); peerRecords.set(record.id, { entry, stream: record.stream, models: record.models }); peerTell('ADDED', record.id, entry); return entry; },
    // patch：{ spec?, status?, offline?, stream?, models? }，spec、status 整个替换。
    change(id, { stream, models, ...patch }) {
      const old = peerRecords.get(id), entry = peerEntry({ ...old.entry, ...patch });
      peerRecords.set(id, { entry, stream: stream ?? old.stream, models: models ?? old.models });
      peerTell('MODIFIED', id, entry);
    },
    remove(id) { const { entry } = peerRecords.get(id); peerRecords.delete(id); peerTell('DELETED', id, entry); },
  };
  // 别的机器的 coda/machine@1 记录：`peers.machine(id, { offline })` 上线、下线或更新（owner 同 id，status.offline 为 true 即离线）。
  const machines = new Map();
  const machineTell = (type, id, entry) => { for (const { fn } of [...machineWatchers]) fn({ type, id, entry: structuredClone(entry) }); };
  // silent：不发 watch 通知（宿主不会为「跨过离线阈值」主动推送），只有重读 list 才看得到。
  peers.machine = (id, { offline = false, silent = false } = {}) => {
    const entry = { owner: id, location: id, id, plugin: 'coda', local: false, spec: { name: id }, status: offline ? { offline: true } : {}, version: String(++peerVersion) };
    if (!silent) machineTell(machines.has(id) ? 'MODIFIED' : 'ADDED', id, entry);
    machines.set(id, entry);
  };
  const list = coda.list;
  coda.list = async (kind, filter) => [...await list(kind, filter), ...(kind === 'model-router/source@1' ? [...peerRecords.values()].map(({ entry }) => structuredClone(entry)) : []), ...(kind === 'coda/machine@1' ? [...machines.values()].map(entry => structuredClone(entry)) : [])];
  coda.openStream = async (ref, name, { method = 'GET', suffix = '', search = '', headers = {}, body, signal } = {}) => {
    opened.push({ id: ref.id, name, method, suffix, search, headers, body: body === undefined ? null : String(body) });
    const peer = peerRecords.get(ref.id);
    if (!peer?.stream) throw Object.assign(new Error('持有机连不上'), { code: 'service_unavailable', effects: 'none' });
    return peer.stream(new Request(`http://localhost${suffix || '/'}${search}`, { method, headers, signal, ...(body === undefined ? {} : { body }) }), ref);
  };
  coda.query = async (ref, operation) => {
    const peer = peerRecords.get(ref.id);
    if (operation !== 'models' || !peer?.models) throw Object.assign(new Error(`没有 ${ref.id} 的 ${operation}`), { code: 'not_found', effects: 'none' });
    return typeof peer.models === 'function' ? peer.models() : peer.models;
  };
  // 本机某一协议种类的全部记录（policy@1、models@1、source@1 都用这个读）；调某条 source@1 记录的操作。
  const recordsOf = kind => host.coda.list(kind, { scope: 'local' });
  const callSource = (recordId, operation, input) => host.call({ kind: 'model-router/source@1', id: recordId }, operation, input);
  // 经 host.stream 调某条 source@1 记录的 direct 流：path 是协议的路径后缀（可带查询串），返回上游透传回来的 Response。
  const direct = (recordId, path, { method = 'POST', body, headers = {}, signal } = {}) => host.stream({ kind: 'model-router/source@1', id: recordId }, 'direct',
    new Request(`http://localhost${path}`, { method, headers: { ...(body !== undefined && typeof body !== 'string' ? { 'content-type': 'application/json' } : {}), ...headers }, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }), ...(signal ? { signal } : {}) }));
  // 模拟 coda.serve('source-admin') 的一次请求：返回 { response, body }（body 是解析后的 JSON，text 是原文）。
  const admin = async (path, { method = 'GET', body, raw, caller } = {}) => {
    const request = new Request(`http://localhost${path}`, { method, ...(body === undefined && raw === undefined ? {} : { body: raw ?? JSON.stringify(body) }) });
    const response = await host.serve('source-admin', request, caller ? { caller } : undefined), text = await response.text();
    return { response, text, body: JSON.parse(text) };
  };
  return { host, coda, services, emit, own, call, recordsOf, callSource, direct, admin, counts, fail, watchers, sourceWatchers, machineWatchers, peers, views };
}

export const settle = () => new Promise(resolve => setImmediate(resolve));
export async function waitFor(check, what) {
  for (let i = 0; i < 500; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error(`等不到：${what}`);
}

// 本地假上游：`handler(req, res, request)`，request 是记下的 { method, url, headers, body }。
export async function upstream(handler) {
  const requests = [], sockets = new Set();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const request = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
      requests.push(request);
      handler(req, res, request);
    });
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`, port, requests,
    async close() { for (const socket of sockets) socket.destroy(); server.close(); await once(server, 'close'); },
  };
}
export const json = (status, body, headers = {}) => (req, res) => {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(text);
};
// 一接上就把连接掐掉的上游：请求必然在响应头之前失败（确定的故障注入，不依赖端口是否空闲）。
export async function resetting() {
  const sockets = new Set(), server = http.createServer();
  server.on('connection', socket => { sockets.add(socket); socket.destroy(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { url: `http://127.0.0.1:${server.address().port}`, async close() { server.close(); await once(server, 'close'); } };
}

// 可控的定时器：什么都不自己触发，测试按毫秒数挑出还没清掉的定时器去触发。
export class FakeTimers {
  list = [];
  set = (fn, ms) => { const timer = { fn, ms, live: true }; this.list.push(timer); return timer; };
  clear = timer => { if (timer) timer.live = false; };
  live(ms) { return this.list.filter(timer => timer.live && timer.ms === ms); }
  fire(ms) {
    const [timer] = this.live(ms);
    assert.ok(timer, `没有还没清掉的 ${ms} 毫秒定时器`);
    timer.live = false;
    timer.fn();
  }
}

// 一个永远不连上的 https 传输：request() 给出的请求发出 'socket' 后就没有下文，由测试在 `made[i].socket` 上手动发 connect、secureConnect。
export function stalledTransport() {
  const made = [];
  return {
    made,
    request(options) {
      const request = new EventEmitter(), socket = new EventEmitter();
      request.end = () => {};
      request.destroy = error => queueMicrotask(() => { request.destroyed = true; request.emit('error', error); request.emit('close'); });
      made.push({ request, socket, options });
      process.nextTick(() => request.emit('socket', socket));
      return request;
    },
  };
}
