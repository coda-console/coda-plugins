// 环境正本的集合与读写操作：锚点 coda/environment-manager@1 的 list、draft、save（新建），coda/work-environment@2 的 get、draft、save（修改）、
// bind、configure、retire 与只限本机编排调的准入 admit。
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
const listed = (name, items) => items.length ? { [name]: items } : {};

// 记录槽位按本机绑定派生的 allowedOperations，键是授权的规范串，值是派生它的全部槽位（几个槽位可绑同一条记录）。
function derived(slots = [], bindings = []) {
  const from = new Map();
  for (const slot of slots.filter(item => item.kind)) {
    const record = bindings.find(item => item.slot === slot.id)?.record;
    for (const operation of record ? slot.operations : []) {
      const key = canonical({ protocol: slot.kind, operation, recordId: record.recordId });
      from.set(key, [...from.get(key) ?? [], slot.id]);
    }
  }
  return from;
}

// 有效定义里合成出来的两段：席位角色接在环境角色之后，设置槽位的本机取值并进各插件设置。
const roleOf = (spec, seat) => [spec.role, seat?.role].filter(Boolean).join('\n\n') || undefined;
function settingsOf(spec) {
  const values = structuredClone(spec.settings ?? {});
  for (const { slot: id, value } of spec.local?.slots ?? []) {
    const slot = spec.slots.find(candidate => candidate.id === id);
    if (value !== undefined) (values[slot.plugin] ??= {})[slot.setting] = value;
  }
  return values;
}
// 合成后仍须合协议的上限（角色正文的长度、每个插件的设置键数），否则 admit 给不出合协议的有效定义。长度按码位数，同 schema。
const ROLE = WORK_ENVIRONMENT_V2_PROTOCOL.spec.$defs.text.maxLength, KEYS = WORK_ENVIRONMENT_V2_PROTOCOL.spec.properties.settings.additionalProperties.maxProperties;
function oversize(spec) {
  if ((spec.presets ?? []).some(seat => [...roleOf(spec, seat) ?? ''].length > ROLE)) return `席位角色接上环境角色后超过 ${ROLE} 字`;
  const plugin = Object.entries(settingsOf(spec)).find(([, values]) => Object.keys(values).length > KEYS)?.[0];
  return plugin ? `插件 ${plugin} 的设置并入槽位取值后超过 ${KEYS} 项` : null;
}

// 对 Agent 的下限：环境与席位的 requires 取高，隔离再与 harness.minimumIsolation 取高（协议 spec.requires 的合并规则）。
const ISOLATION = ['app-sealed', 'os-sandbox'], RELOAD = ['session-locked', 'cold-reload', 'dynamic'];
const higher = (order, ...values) => values.filter(Boolean).sort((a, b) => order.indexOf(b) - order.indexOf(a))[0];
function merged(...all) {
  const flag = pick => all.some(item => pick(item ?? {}) === true) || undefined;
  const imageInput = flag(item => item.modalities?.imageInput), imageToolResult = flag(item => item.modalities?.imageToolResult);
  const value = { ...optional('isolation', higher(ISOLATION, ...all.map(item => item?.isolation))), ...optional('mcpReload', higher(RELOAD, ...all.map(item => item?.mcpReload))),
    ...optional('systemPrompt', flag(item => item.systemPrompt)),
    ...(imageInput || imageToolResult ? { modalities: { ...optional('imageInput', imageInput), ...optional('imageToolResult', imageToolResult) } } : {}) };
  return Object.keys(value).length ? value : undefined;
}
// 运行时声明的能力是否满足下限；没有能力声明就只满足空下限。
const meets = (need = {}, has = { modalities: {} }) => ISOLATION.indexOf(has.isolation) >= ISOLATION.indexOf(need.isolation)
  && RELOAD.indexOf(has.mcpReload) >= RELOAD.indexOf(need.mcpReload) && (!need.systemPrompt || has.systemPrompt === true)
  && (!need.modalities?.imageInput || has.modalities.imageInput === true) && (!need.modalities?.imageToolResult || has.modalities.imageToolResult === true);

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
  // 要改的环境：退役是终态，之后的写操作一律拒绝，记录留着。
  async function live(id) {
    const entry = await current(id);
    if (entry.status.state === 'retired') throw fail('invalid_state', '环境已退役，不再接受修改');
    return entry;
  }
  const expecting = (entry, revision) => {
    if (entry.version !== revision) throw fail('revision_conflict', '环境已被改过，请重读后再改');
  };
  // 只改状态的写入（configure、retire）：定义原样，状态换成 state。
  const restate = async (entry, state) => {
    const saved = await coda.put({ kind: ENVIRONMENT, key: entry.key }, { spec: entry.spec, status: { ...entry.status, state } });
    return { revision: saved.version, state };
  };
  // 修改的续做：done 说当前记录已是这次要的样子就回结果；修订还是 expectedRevision 就是没写；都不是说不清。
  const settled = (done, result) => async ({ record: ref, input }) => {
    const entry = await current(ref.id);
    if (done(entry, input)) return result(entry, input);
    if (entry.version === input.expectedRevision) throw fail('invalid_state', '这次修改没有生效，请重新提交');
    throw coda.error('conflict', '环境已被改成别的内容，这次修改是否生效说不清，请重读后再改', { effects: 'unknown' });
  };

  // 改绑（#124 第四节第 5 小节）：只动点名的席位与槽位，null 为解绑。席位须已声明；密文槽位一律不能绑定，值只经宿主的只写通道；
  // 记录槽位只绑本机持有的记录，派生的 allowedOperations 随绑定重算，手写的留着，两者不得重合（否则解绑时分不清）。
  function rebound(spec, { presets = [], slots = [] }) {
    const { presets: seated = [], slots: bound = [], ...rest } = spec.local ?? {};
    const seats = new Map(seated.map(item => [item.presetId, item])), bindings = new Map(bound.map(item => [item.slot, item]));
    for (const { presetId, binding } of presets) {
      if (!spec.presets?.some(preset => preset.presetId === presetId)) throw fail('invalid_input', `席位 ${presetId} 不存在`);
      if (binding) seats.set(presetId, { presetId, binding }); else seats.delete(presetId);
    }
    for (const item of slots) {
      const slot = spec.slots?.find(candidate => candidate.id === item.slot);
      if (!slot) throw fail('invalid_input', `槽位 ${item.slot} 不存在`);
      if (slot.field) throw fail('invalid_input', `密文槽位 ${item.slot} 不能绑定，值只经只写通道`);
      if (Object.hasOwn(item, 'record') !== Boolean(slot.kind)) throw fail('invalid_input', `槽位 ${item.slot} 的绑定与槽位类型不符`);
      if (item.record && (item.record.holder ?? holder) !== holder) throw fail('invalid_input', '记录槽位只能绑定本机持有的记录');
      if ((slot.kind ? item.record : item.value) === null) bindings.delete(item.slot); else bindings.set(item.slot, item);
    }
    const before = derived(spec.slots, bound), after = derived(spec.slots, [...bindings.values()]);
    const { allowedOperations = [], ...capabilities } = spec.capabilities ?? {};
    const written = allowedOperations.filter(item => !before.has(canonical(item)));
    if (written.some(item => after.has(canonical(item)))) throw fail('invalid_input', '记录槽位派生的授权与手写授权重合');
    const allowed = [...written, ...[...after.keys()].map(key => JSON.parse(key))];
    // 第一次物化时补出完整的能力段：mode 必填，记录没写就取 explicit（按本段与 plugins 生效，即省略能力段时的含义）。
    return { ...spec, ...(spec.capabilities || allowed.length ? { capabilities: { mode: 'explicit', ...capabilities, ...listed('allowedOperations', allowed) } } : {}),
      local: { ...rest, ...listed('presets', [...seats.values()]), ...listed('slots', [...bindings.values()]) } };
  }

  // 只认本机宿主自己的调用：调用方只有本机的 machine（可带会话来历与主体），页面、原生、插件、别台转来的都不是。
  const orchestrated = caller => caller?.machine === holder && Object.keys(caller).every(name => ['machine', 'parent', 'principal'].includes(name));

  // 有效定义快照：从已校验的记录派生，只取批准上限内的私有插件锁与插件授权，预设会话再按席位的工具子集收紧。
  // 设置槽位的本机取值并进设置；槽位声明与 local 不进快照，密文值本来就不在记录里。
  function effective(spec, seat, binding) {
    const { plugins = [], capabilities, local = {} } = spec;
    const approved = local.approved ?? { plugins: [], grants: [], slots: [] }, tools = seat?.tools ?? {};
    const usable = plugin => !tools.plugins || tools.plugins.includes(plugin);
    const kept = plugins.filter(item => usable(item.plugin) && (item.scope !== 'private'
      || approved.plugins.some(lock => lock.plugin === item.plugin && equal(lock.source, item.source))));
    const ids = new Set(kept.map(item => item.plugin)), values = settingsOf(spec);
    // 槽位派生的授权：任一来源槽位既在席位的工具子集里、又在批准上限内就留下；手写的只在席位没限定槽位时留下。
    const from = derived(spec.slots, local.slots);
    const operation = item => from.get(canonical(item))?.some(slot => (!tools.slots || tools.slots.includes(slot))
      && approved.slots.some(grant => grant.slot === slot && grant.protocol === item.protocol && grant.operation === item.operation)) ?? !tools.slots;
    const granted = item => ids.has(item.plugin) && approved.grants.some(grant => grant.plugin === item.plugin && grant.protocol === item.protocol && grant.operation === item.operation);
    return {
      ...optional('fileSource', spec.fileSource), ...listed('plugins', kept),
      ...(capabilities ? { capabilities: { ...capabilities,
        ...(capabilities.allowedOperations ? { allowedOperations: capabilities.allowedOperations.filter(operation) } : {}),
        ...(capabilities.grants ? { grants: capabilities.grants.filter(granted) } : {}) } } : {}),
      ...optional('harness', spec.harness), ...optional('requires', merged(spec.requires, seat?.requires)),
      ...optional('preferredAgents', spec.preferredAgents),
      ...(Object.keys(values).some(id => ids.has(id)) ? { settings: Object.fromEntries(Object.entries(values).filter(([id]) => ids.has(id))) } : {}),
      ...optional('role', roleOf(spec, seat)),
      ...optional('instructions', spec.instructions), ...optional('binding', binding),
    };
  }

  // 本人保存的定义：先按协议 schema 核对形状，再把批准上限换成它所需的集合，过记录校验。
  function checked(spec, status) {
    if (!shape(spec)) throw fail('invalid_input', explain(shape.errors, 'spec'));
    const next = { ...spec, local: { ...spec.local, approved: approved(spec) } };
    const problem = problemOf(next, status) || oversize(next);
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
      const entry = await live(ctx.record.id);
      if (entry.version !== base) throw fail('revision_conflict', '环境已被改过，请基于最新修订起草');
      const next = checked(spec, entry.status);
      return stash(ctx.id, entry.id, next, changes(entry.spec, next), base);
    }, stashed),
    save: write(async (input, ctx) => {
      const entry = await live(ctx.record.id), state = await store.read();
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
    bind: write(async (input, ctx) => {
      const entry = await live(ctx.record.id);
      expecting(entry, input.expectedRevision);
      const spec = rebound(entry.spec, input), problem = problemOf(spec, entry.status) || oversize(spec);
      if (problem) throw fail('invalid_input', problem);
      const saved = await coda.put({ kind: ENVIRONMENT, key: entry.key }, { spec, status: { ...entry.status, setup: setupOf(spec) } });
      return { revision: saved.version };
    }, settled((entry, input) => equal(rebound(entry.spec, input), entry.spec), entry => ({ revision: entry.version }))),
    // 启用与停用。宿主开关关着时只放行 disabled，由宿主核权，这里不再判。
    configure: write(async (input, ctx) => {
      const entry = await live(ctx.record.id);
      expecting(entry, input.expectedRevision);
      return restate(entry, input.state);
    }, settled((entry, input) => entry.status.state === input.state, (entry, input) => ({ revision: entry.version, state: input.state }))),
    retire: write(async (input, ctx) => {
      const entry = await live(ctx.record.id);
      expecting(entry, input.expectedRevision);
      return restate(entry, 'retired');
    }, settled(entry => entry.status.state === 'retired', entry => ({ revision: entry.version, state: 'retired' }))),

    // 准入（设计第四节第 2 小节）：只读，每次现算不缓存。主体由宿主填写，本机记录只给机主，暂无可拒的主体；
    // Agent 须是席位绑定的那个，满足环境与席位合并的 requires 和席位的实现限定，这两项按参与者的运行时记录核对。
    admit: async (input, ctx) => {
      if (!orchestrated(ctx.caller)) throw fail('forbidden', '准入只由本机编排调用');
      const { spec, status, version } = await current(ctx.record.id), deny = reason => ({ decision: 'deny', reason });
      if (status.state !== 'active') return deny(status.state);
      if (problemOf(spec, status) || oversize(spec)) return deny('invalid');
      const presetId = spec.selectionMode === 'preset' ? input.preset ?? spec.defaultPresetId : input.preset;
      const seat = presetId === undefined ? undefined : spec.presets?.find(preset => preset.presetId === presetId);
      if (presetId !== undefined && !seat) return deny('not-permitted');
      if (gaps(spec).some(gap => gap.kind !== 'preset' || gap.id === presetId)) return deny('setup-incomplete');
      const binding = seat && spec.local.presets.find(item => item.presetId === presetId).binding, { participant } = input;
      if (binding && binding.agentRef !== participant.agentRef) return deny('not-permitted');
      const need = merged(spec.requires, seat?.requires, { isolation: spec.harness?.minimumIsolation }), implementations = seat?.agent?.implementations;
      if (implementations || !meets(need)) {
        if (participant.runtime?.holder !== holder) return deny('not-permitted');
        const { kind, id } = participant.runtime;
        const runtime = await coda.get({ kind, id });
        if ((implementations && !implementations.includes(runtime?.spec.agent)) || !meets(need, runtime?.spec.capabilities)) return deny('not-permitted');
      }
      return { decision: 'allow', revision: version, effective: effective(spec, seat, binding) };
    },
  };

  return { anchor, environment };
}
