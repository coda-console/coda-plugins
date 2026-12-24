import { readFileSync } from 'node:fs';
import { CORE_PROTOCOLS, parseProtocolName, RESOURCE_PROTOCOL } from '@coda-console/protocol/protocol';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createMockCoda } from '../../../test/helpers/mock-coda.mjs';

const PLUGINS = new URL('../../../plugins/', import.meta.url);
const send = message => process.send(message);
const result = (status, rule, message) => send({ status, rule, message });

function definitionOf(kind, own) {
  const local = own.find(definition => definition.name === kind) ?? CORE_PROTOCOLS[kind];
  if (local) return local;
  const namespace = parseProtocolName(kind)?.namespace;
  if (!namespace) return;
  try {
    const manifest = JSON.parse(readFileSync(new URL(`${namespace}/package.json`, PLUGINS), 'utf8'));
    return manifest.contributes?.protocols?.find(definition => definition.name === kind);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function checkRegistrations(contributes, registered) {
  const own = contributes.protocols ?? [], uncertain = new Set();
  const operations = new Set(), streams = new Set(), allowedOperations = new Set(), allowedStreams = new Set();
  let problems = 0;
  const flag = (status, rule, message) => { problems++; result(status, rule, message); };
  const required = (contributes.protocolImplementations ?? []).map(item => typeof item === 'string' ? { kind: item } : item);
  for (const { kind, commands = {}, optional } of [
    ...required, ...(contributes.optionalProtocolImplementations ?? []).map(kind => ({ kind, optional: true })),
  ]) {
    const definition = definitionOf(kind, own);
    if (!definition) {
      if (optional) continue;
      uncertain.add(kind);
      flag('unverified', 'module.definition', `本地找不到协议 ${kind} 的定义`);
      continue;
    }
    for (const [name, { codaOnly }] of Object.entries(definition.operations ?? {})) {
      if (!codaOnly && !Object.hasOwn(commands, name)) {
        // A resource plugin offers only the operations it actually supports.
        (optional || kind === RESOURCE_PROTOCOL.name ? allowedOperations : operations).add(`${kind}/${name}`);
      }
    }
    for (const name of Object.keys(definition.streams ?? {})) (optional ? allowedStreams : streams).add(`${kind}/${name}`);
  }
  for (const [label, expected, actual, allowed] of [
    ['操作', operations, registered.operations, allowedOperations], ['流', streams, registered.streams, allowedStreams],
  ]) {
    const actualKeys = new Set(actual);
    for (const key of expected) {
      if (!actualKeys.has(key)) flag('fail', 'module.unregistered', `清单声明的${label}没有登记：${key}`);
    }
    for (const key of actual) {
      if (!expected.has(key) && !allowed.has(key) && !uncertain.has(key.slice(0, key.lastIndexOf('/')))) {
        flag('fail', 'module.unlisted', `登记了清单未声明由模块实现的${label}：${key}`);
      }
    }
  }
  if (!problems) result('pass', 'module.registered', `${registered.operations.length} 个操作、${registered.streams.length} 个流与清单一致`);
}

async function check({ dir, manifest, settings }) {
  const contributes = manifest.contributes ?? {};
  const host = createMockCoda({ plugin: { id: manifest.id ?? manifest.name, path: dir, state: process.env.CODA_PLUGIN_STATE, protocols: contributes.protocols }, settings });
  let step = 'load';
  try {
    send({ step });
    const module = await import(pathToFileURL(resolve(dir, manifest.main)).href);
    step = 'activate';
    send({ step });
    await module.activate(host.coda);
    result('pass', 'module.activate', `activate 完成：${manifest.main}`);
    try {
      checkRegistrations(contributes, host.registered());
    } finally {
      step = 'deactivate';
      send({ step });
      await module.deactivate?.();
      await host.dispose();
    }
    result('pass', 'module.deactivate', '模块生命周期已结束');
  } catch (error) {
    result('fail', `module.${step}`, `${step} 失败：${error?.message ?? error}`);
  } finally {
    host.close();
  }
}

process.on('disconnect', () => process.exit());
process.once('message', async request => {
  await check(request);
  process.send({ done: true }, () => process.exit());
});
