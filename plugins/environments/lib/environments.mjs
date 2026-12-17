// 环境正本的集合与读写操作：锚点 coda/environment-manager@1 的 list、draft、save（新建），coda/work-environment@2 的 get、draft、save（修改）。
// 修订号用记录信封的 version（`<sequence>:<version>`）。写操作只认宿主标注的原生机主调用。同一调用号的重放与查回由宿主的
// 可续做调用返回原结果，插件不另记请求；进程在调用中途换代时，`resume` 读当前记录，按要写入定义的摘要和修订判断写入是否已生效。
// 插件只判业务冲突：修改按 expectedRevision 防覆盖，采用草稿还要核对草稿的基准修订。草稿正文只在插件自有存储，不改记录。
// 记录只放密文键名声明：写入前先按协议 schema 核对 spec 形状，再一律过 workEnvironmentV2RecordProblem，密文槽位的键写进普通设置、密文槽位被绑定都被拒。
import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { workEnvironmentV2RecordProblem } from '@coda-console/protocol/client/work-environment.mjs';
import { WORK_ENVIRONMENT_V2_PROTOCOL } from '@coda-console/protocol/protocol';
import { explain, newAjv } from '@coda-console/protocol/validate';

export const ENVIRONMENT = 'coda/work-environment@2';
export const MANAGER = 'coda/environment-manager@1';

const shape = newAjv().compile(WORK_ENVIRONMENT_V2_PROTOCOL.spec);
const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
  : value !== null && typeof value === 'object'
    ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
    : JSON.stringify(value);
const sha256 = text => createHash('sha256').update(text).digest('hex');
const digestOf = spec => `sha256:${sha256(canonical(spec))}`;
const uuidOf = hex => `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;

// 新记录的 key（设计第六节第 1 小节）：迁移来的按来源取 `env:<旧环境 ID>` 或 `project:<目录 ID>`；
// 本机新建的取 `env:` 加由 requestId 派生的 UUID，续做时也能找回同一条。
function keyOf(spec, requestId) {
  if (spec.legacy?.environmentId) return `env:${spec.legacy.environmentId}`;
  if (spec.legacy?.project) return `project:${spec.legacy.project}`;
  return `env:${uuidOf(sha256(`new\0${requestId}`))}`;
}

// 批准上限：save 即本人确认，整份替换为这份定义所需的私有插件锁、插件授权与记录槽位操作。
function approved({ plugins = [], capabilities = {}, slots = [] }) {
  const grants = (capabilities.grants ?? []).map(({ plugin, protocol, operation }) => ({ plugin, protocol, operation }));
  return {
    plugins: plugins.filter(item => item.scope === 'private').map(({ plugin, source }) => ({ plugin, source })),
    grants: [...new Map(grants.map(grant => [canonical(grant), grant])).values()],
    slots: slots.filter(slot => slot.kind).flatMap(({ id, kind, operations }) => operations.map(operation => ({ slot: id, protocol: kind, operation }))),
  };
}

// 密文槽位：是否已设由宿主现查后填写，插件只列槽位，`set` 先占位为 false；值从不经过这里。
const secrets = ({ slots = [] }) => slots.filter(slot => slot.field).map(slot => ({ slot: slot.id, set: false }));

// 配置缺口：未绑定的记录与设置槽位、未绑定执行的席位。密文是否已设是执行时的事实，由宿主准入时现查，不算在这里。
function gaps({ slots = [], presets = [], local = {} }) {
  const bound = new Set((local.slots ?? []).map(item => item.slot)), seated = new Set((local.presets ?? []).map(item => item.presetId));
  return [
    ...slots.filter(slot => !slot.field && !bound.has(slot.id)).map(slot => ({ kind: 'slot', id: slot.id })),
    ...presets.filter(preset => !seated.has(preset.presetId)).map(preset => ({ kind: 'preset', id: preset.presetId })),
  ];
}
const setupOf = spec => gaps(spec).length ? 'incomplete' : 'ready';

// 对比摘要：按 spec 顶层段比，新建相对空环境。
const changes = (before, after) => [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
  .filter(path => !equal(before[path], after[path]))
  .map(path => ({ path, change: !Object.hasOwn(before, path) ? 'added' : !Object.hasOwn(after, path) ? 'removed' : 'changed' }));

const optional = (name, value) => value === undefined ? {} : { [name]: value };

export function createEnvironments(coda, { store, holder }) {
  const fail = (code, message) => coda.error(code, message, { effects: 'none' });
  const problemOf = (spec, status) => workEnvironmentV2RecordProblem({ spec, status }, { holder });
  const record = entry => ({ kind: ENVIRONMENT, id: entry.id });
  const locals = () => coda.list(ENVIRONMENT, { scope: 'local' });
  let chain = Promise.resolve();
  const serial = fn => { const run = chain.then(fn); chain = run.catch(() => {}); return run; };

  function manage(entry) {
    return { projection: 'manage', record: record(entry), revision: entry.version, spec: entry.spec,
      status: { ...entry.status, setup: setupOf(entry.spec) }, gaps: gaps(entry.spec), secrets: secrets(entry.spec) };
  }

  // 席位摘要：本环境配置不齐或席位没绑执行为 setup-incomplete，环境不在 active 为 unavailable。
  function choices(entry) {
    const { spec } = entry, missing = gaps(spec);
    return spec.presets.map(({ presetId, title, icon, summary }) => {
      const incomplete = missing.some(gap => gap.kind !== 'preset' || gap.id === presetId);
      const reason = incomplete ? 'setup-incomplete' : entry.status.state !== 'active' ? 'unavailable' : null;
      return { presetId, title, ...optional('icon', icon), ...optional('summary', summary), available: !reason, ...(reason ? { reason } : {}) };
    });
  }

  // use 投影只从通过记录校验的记录派生：预设环境只给席位摘要与默认席位，无预设环境给不含本机部分的定义。
  function use(entry) {
    const problem = problemOf(entry.spec, entry.status);
    if (problem) throw fail('invalid_state', `环境记录不合规：${problem}`);
    const { spec } = entry, base = { projection: 'use', record: record(entry), revision: entry.version };
    if (spec.selectionMode === 'preset') {
      return { ...base, name: spec.name, ...optional('icon', spec.icon), state: entry.status.state, setup: setupOf(spec),
        selectionMode: 'preset', presets: choices(entry), defaultPresetId: spec.defaultPresetId };
    }
    const { local, ...shared } = spec;
    return { ...base, state: entry.status.state, setup: setupOf(spec), spec: shared };
  }

  async function current(id) {
    const entry = await coda.get({ kind: ENVIRONMENT, id });
    if (!entry?.local) throw fail('not_found', '本机没有这条环境');
    return entry;
  }

  // 本人保存的定义：先按协议 schema 核对形状，再把批准上限换成它所需的集合，过记录校验。
  function checked(spec, status) {
    if (!shape(spec)) throw fail('invalid_input', explain(shape.errors, 'spec'));
    const next = { ...spec, local: { ...spec.local, approved: approved(spec) } };
    const problem = problemOf(next, status);
    if (problem) throw fail('invalid_input', problem);
    return next;
  }

  // 采用草稿：只认同一目标、摘要相符、基准修订仍是当前修订的草稿；不符的草稿留着。保存成功后由调用方删掉它。
  function adopt(state, target, { draftId, digest }, revision) {
    const draft = state.drafts[draftId];
    if (!draft || draft.target !== target) throw fail('not_found', '没有这份草稿');
    if (draft.digest !== digest) throw fail('conflict', '草稿摘要不符');
    if (draft.base !== revision) throw fail('revision_conflict', '草稿起草后环境已被改过，请按最新修订重新起草');
    return draft.spec;
  }

  // 草稿号由宿主的调用号派生：续做时按它找回这份草稿。
  const draftIdOf = callId => uuidOf(sha256(`draft\0${callId}`));
  async function stash(callId, target, spec, change, base) {
    const state = await store.read(), draftId = draftIdOf(callId), digest = digestOf(spec);
    state.drafts[draftId] = { target, digest, spec, changes: change, ...optional('base', base), createdAt: Date.now() };
    await store.write();
    return { draftId, digest, changes: change };
  }
  // 起草的续做：草稿已存下就回同样的结果，没存下就是什么也没做。
  async function stashed(call) {
    const draft = (await store.read()).drafts[draftIdOf(call.id)];
    if (!draft) throw fail('invalid_state', '起草没有完成，请重新起草');
    return { draftId: draftIdOf(call.id), digest: draft.digest, changes: draft.changes };
  }
  // 保存的续做要比对的摘要：给的 spec 过校验后的样子，或所采用草稿的摘要（两者同一算法）。
  const intended = (input, status) => input.digest ?? digestOf(checked(input.spec, status));

  // 写操作：只认原生机主，同一时刻只做一个；同一调用号不会再交到 run，换代后交给 resume。
  function write(run, resume) {
    return {
      run: (input, ctx) => {
        if (!(ctx.caller?.source === 'native' && ctx.caller.principal?.owner === true)) throw fail('forbidden', '环境只能由机主在原生客户端里修改');
        return serial(() => run(input, ctx));
      },
      resume: call => serial(() => resume(call)),
    };
  }

  const anchor = {
    async list({ projection, fileSource }) {
      const entries = (await locals()).filter(entry => !fileSource
        || (fileSource.kind === 'none' ? !entry.spec.fileSource
          : entry.spec.fileSource?.kind === fileSource.kind && (fileSource.project === undefined || entry.spec.fileSource.project === fileSource.project)));
      return { environments: entries.filter(entry => projection === 'manage' || !problemOf(entry.spec, entry.status)).map(entry => ({
        record: record(entry), revision: entry.version, name: entry.spec.name, ...optional('icon', entry.spec.icon),
        state: entry.status.state, setup: setupOf(entry.spec), ...optional('fileSource', entry.spec.fileSource),
        ...(projection === 'use' && entry.spec.selectionMode === 'preset' ? { presets: choices(entry) } : {}),
      })) };
    },
    draft: write(async ({ spec }, ctx) => {
      const next = checked(spec, undefined);
      return stash(ctx.id, ctx.record.id, next, changes({}, next));
    }, stashed),
    save: write(async (input, ctx) => {
      const status = { state: 'active' }, state = await store.read();
      const spec = checked(input.spec ?? adopt(state, ctx.record.id, input, undefined), status);
      const at = { kind: ENVIRONMENT, key: keyOf(spec, input.requestId) };
      if ((await locals()).some(entry => entry.key === at.key)) throw fail('conflict', '这条环境已经存在');
      const entry = await coda.put(at, { spec, status: { ...status, setup: setupOf(spec) } });
      if (input.draftId) { delete state.drafts[input.draftId]; await store.write(); }
      return manage(entry);
    }, async ({ input }) => {
      // 摘要相同的定义带着本次请求该落的 key（迁移来源也在定义里），就是这次写下的那条。
      const digest = intended(input, { state: 'active' });
      const entry = (await locals()).find(one => digestOf(one.spec) === digest && one.key === keyOf(one.spec, input.requestId));
      if (!entry) throw fail('invalid_state', '新建没有生效，请重新保存');
      return manage(entry);
    }),
  };

  const environment = {
    get: async ({ projection }, ctx) => {
      const entry = await current(ctx.record.id);
      return projection === 'manage' ? manage(entry) : use(entry);
    },
    draft: write(async ({ base, spec }, ctx) => {
      const entry = await current(ctx.record.id);
      if (entry.version !== base) throw fail('revision_conflict', '环境已被改过，请基于最新修订起草');
      const next = checked(spec, entry.status);
      return stash(ctx.id, entry.id, next, changes(entry.spec, next), base);
    }, stashed),
    save: write(async (input, ctx) => {
      const entry = await current(ctx.record.id), state = await store.read();
      if (entry.version !== input.expectedRevision) throw fail('revision_conflict', '环境已被改过，请重读后再保存');
      const spec = checked(input.spec ?? adopt(state, entry.id, input, entry.version), entry.status);
      const saved = await coda.put({ kind: ENVIRONMENT, key: entry.key }, { spec, status: { ...entry.status, setup: setupOf(spec) } });
      if (input.draftId) { delete state.drafts[input.draftId]; await store.write(); }
      return manage(saved);
    }, async ({ record: ref, input }) => {
      // 现在的定义就是要写的那份，即已生效（内容没变的写入不改修订）；修订还是 expectedRevision 就是没写；都不是说不清。
      const entry = await current(ref.id);
      if (digestOf(entry.spec) === intended(input, entry.status)) return manage(entry);
      if (entry.version === input.expectedRevision) throw fail('invalid_state', '保存没有生效，请重新保存');
      throw coda.error('conflict', '环境已被改成别的内容，这次保存是否生效说不清，请重读后再改', { effects: 'unknown' });
    }),
  };

  return { anchor, environment };
}
