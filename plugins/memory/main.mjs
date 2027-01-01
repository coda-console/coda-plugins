// 研究记忆的宿主适配：盘上每本记忆给一条 memory/book@1 记录（key 是本名），本机给一条 memory/engine@3 节点记录，处理它们的操作。
// 找记录、转到持有机、离线与停用都归宿主；业务在 lib/service.mjs，这里不碰文件系统。
// 只给机主的会话直接用：每个操作先拒访客（principal.owner 为 false）和别的插件（有 caller.plugin），在任何读盘之前。
// 插件也要拒，是因为它的流程步骤和自己发起的调用不带 principal，访客能借它绕进来。别台机主会话来的调用同样不带 principal，但没有 plugin，照常放行。
import { hostname } from 'node:os';
import { BOOK_OPERATIONS } from './lib/definitions.mjs';
import * as service from './lib/service.mjs';
import { readSettings } from './lib/settings.mjs';

const BOOK = 'memory/book@1', ENGINE = 'memory/engine@3', MACHINE = 'coda/machine@1';
const RETRY_MS = 30_000;

export async function activate(coda) {
  const stateDir = coda.plugin.state;
  let machine = { id: null, name: hostname() }, publishing = Promise.resolve(); // 机器记录到之前名字先用主机名
  let stopped = false, retry = null;
  coda.onDispose(() => { stopped = true; clearTimeout(retry); });
  const replace = (kind, items) => {
    if (stopped) throw new Error('插件已停用');
    return coda.replace(kind, items);
  };

  // 按盘上现有的本整份给出记录，返回各本的条目。一次接一次做，后一次总是读到更新的盘面，不会把刚建的本撤掉。
  const publish = () => publishing = publishing.catch(() => {}).then(async () => {
    await replace(ENGINE, [{ key: 'local', spec: { machine: machine.name } }]);
    return replace(BOOK, (await service.bookNames(stateDir)).map(name => ({ key: name, spec: { name, machine: machine.name } })));
  });
  // 启动和改名时用：登记不上就隔一会儿再试，直到成功。宿主只在有调用用到时才重新激活，而一条记录都没有时不会有调用。
  const register = () => publish().catch(failure => {
    if (stopped) return;
    console.error(`研究记忆：登记记录失败，${RETRY_MS / 1000} 秒后再试：${failure.message}`);
    clearTimeout(retry);
    retry = setTimeout(register, RETRY_MS);
  });

  const handle = (kind, operation, run) => coda.handle(kind, operation, async (input, ctx) => {
    if (ctx.caller?.plugin || ctx.caller?.principal?.owner === false) throw coda.error('forbidden', '研究记忆只给机主的会话直接用，访客和别的插件不能读写', { effects: 'none' });
    if (!machine.id) throw coda.error('service_unavailable', '还没读到本机的机器记录，稍后再试', { effects: 'none' });
    try { return await run(input, { stateDir, settings: readSettings(await coda.settings.get()), holder: machine.id, remote: ctx.caller?.machine !== machine.id, signal: ctx.signal }, ctx); } catch (failure) {
      // 业务错误码原样交给调用方：改动生效前失败是 none，已写下一部分（消息里说明了）是 some。
      if (failure.effects || !/^[a-z_]+$/.test(failure.code ?? '')) throw failure;
      throw coda.error(failure.code, failure.message, { effects: failure.written ? 'some' : 'none' });
    }
  });

  for (const operation of BOOK_OPERATIONS) {
    handle(BOOK, operation, async (input, context, { record }) => {
      const result = await service[operation]({ ...context, name: record.key }, input);
      return operation === 'wake' ? { ...result, machine: machine.name, machineId: machine.id } : result;
    });
  }
  handle(ENGINE, 'create', async ({ name }, context) => {
    const { created, total } = await service.create({ ...context, name });
    const entries = await publish().catch(failure => {
      throw coda.error('service_unavailable', `记忆本 ${name} 已在盘上，但登记记录失败（${failure.message}）：再调一次 memory_engine_create 就会补上`, { effects: created ? 'some' : 'none' });
    });
    return { name, created, address: `coda://memory-1book-21/${entries.find(entry => entry.key === name).id}`, machine: machine.name, machineId: machine.id, total };
  });

  // 机器记录通常在 watch 返回前就交出；来得晚或改了名，就按新名字重新给出。
  await coda.watch(MACHINE, ({ entry }) => {
    const renamed = machine.name !== entry.spec.name;
    machine = { id: entry.id, name: entry.spec.name };
    if (renamed) register();
  }, { scope: 'local' });
  await register();
}
