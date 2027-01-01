// 研究记忆的宿主适配：盘上每本记忆给一条 memory/book@1 记录（key 是本名），本机给一条 memory/engine@3 节点记录，处理它们的操作。
// 找记录、转到持有机、离线与停用都归宿主；业务在 lib/service.mjs，这里不碰文件系统。
// 访客不能用：每个操作先看调用带的身份，是访客就拒绝，在任何读盘之前。别台机主会话来的调用不带身份，照常放行。
import { hostname } from 'node:os';
import { BOOK_OPERATIONS } from './lib/definitions.mjs';
import * as service from './lib/service.mjs';
import { readSettings } from './lib/settings.mjs';

const BOOK = 'memory/book@1', ENGINE = 'memory/engine@3', MACHINE = 'coda/machine@1';

export async function activate(coda) {
  const stateDir = coda.plugin.state;
  let machine = { id: null, name: hostname() }, publishing = Promise.resolve(); // 机器记录到之前名字先用主机名

  // 按盘上现有的本整份给出记录，返回各本的条目。一次接一次做，后一次总是读到更新的盘面，不会把刚建的本撤掉。
  const publish = () => publishing = publishing.catch(() => {}).then(async () => {
    await coda.replace(ENGINE, [{ key: 'local', spec: { machine: machine.name } }]);
    return coda.replace(BOOK, (await service.bookNames(stateDir)).map(name => ({ key: name, spec: { name, machine: machine.name } })));
  });

  const handle = (kind, operation, run) => coda.handle(kind, operation, async (input, ctx) => {
    if (ctx.caller?.principal?.owner === false) throw coda.error('forbidden', '研究记忆只给机主用，访客不能读写', { effects: 'none' });
    if (!machine.id) throw coda.error('service_unavailable', '还没读到本机的机器记录，稍后再试', { effects: 'none' });
    try { return await run(input, { stateDir, settings: readSettings(await coda.settings.get()), holder: machine.id, signal: ctx.signal }, ctx); } catch (failure) {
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
    if (renamed) publish().catch(error => console.error(`研究记忆：机器改名后登记记录失败：${error.message}`));
  }, { scope: 'local' });
  await publish();
}
