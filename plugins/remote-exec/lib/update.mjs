// 更新：查这台的 Coda 后端与已装插件有什么可更新（updates），以及更新（update）。装什么、怎么装都由后端做（coda/machine@1 的权限组 update），
// 这里只加开关、判定点与操作记录。更新在后台进行：update 开始了就回，结局凭 updateId 用 updates 查，后端重启、插件换版都不影响查。
import { begin, errorCode } from './operation.mjs';
import { LOCAL_MACHINE } from './definitions.mjs';

// 能发起的只有这两个插件：本插件的确认流程（update-machine，本人在卡上点了才走到这一步），和替好友转交的好友插件（好友那边同样先经确认流程）。
// 会话与别的插件直接调用一律拒绝，免得绕过确认。查询也只给它们：好友的授权里包不包含更新由好友插件核对。
const FROM = ['remote-exec', 'friends'];

// 一段说明至多这么长：好友的回答有大小上限，几十个插件的失败原因合起来不能超。
const MESSAGE = 300;
const short = value => {
  if (Array.isArray(value)) return value.map(short);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, one]) => [key, key === 'message' && typeof one === 'string' && one.length > MESSAGE ? `${one.slice(0, MESSAGE)}…` : short(one)]));
};

async function run(env, operation, input, ctx, work) {
  const { coda } = env, op = begin(env, operation, ctx, input);
  return op.guard(input, async () => {
    if (!FROM.includes(ctx.caller?.plugin)) throw coda.error('confirmation_required', '更新只能经「更新机器」流程发起，由本人在卡片上确认', { effects: 'none' });
    const here = (await coda.list(LOCAL_MACHINE, { scope: 'local' }))[0];
    if (!here) throw coda.error('update_unavailable', '还读不到这台机器的记录，稍后再试', { effects: 'none' });
    let result;
    try { result = short(await work({ kind: LOCAL_MACHINE, id: here.id })); } catch (error) {
      throw coda.error(errorCode(error), error?.message ?? String(error), { effects: error?.effects ?? 'unknown' });
    }
    await op.record({ result: result.update ?? (result.state ? result : { plugins: result.plugins?.filter(each => each.outcome === 'available').length, backend: result.backend?.state }) });
    return result;
  });
}

export const updates = (env, input, ctx) => run(env, 'updates', input, ctx, here => env.coda.query(here, 'updates', input));

export const update = (env, input, ctx) => run(env, 'update', input, ctx, here => {
  const { what, updateId, to, plugins } = input;
  if (what === 'backend' ? to === undefined || plugins !== undefined : plugins === undefined || to !== undefined)
    throw env.coda.error('invalid_input', '更新后端要给 to，更新插件要给 plugins，只给其中一个', { effects: 'none' });
  // 以 updateId 作幂等键：同一次更新再发一次不会再做。
  return what === 'backend' ? env.coda.call(here, 'update-backend', { updateId, to }, { id: `update:${updateId}` })
    : env.coda.call(here, 'update-plugins', { updateId, plugins }, { id: `update:${updateId}` });
});
