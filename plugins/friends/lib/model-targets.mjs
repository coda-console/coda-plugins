// 可分享的原生模型服务与收到的通知。好友模型分享只走宿主原生一条路：授权正本在持有机的 coda/resource-grant@1，
// 签发、改范围、撤销由好友页直调持有机；发现通知（coda/model-use-notice v3）、接收端挂出 models/f-…、网关入站都由宿主原生处理，这里不参与。
export const MODEL_APIS = ['openai-completions', 'openai-responses', 'anthropic-messages', 'openai-speech'];

/**
 * 空间里这几种接口的模型服务（coda.modelServices.listPhysical()），只给显示与定位：`holder` 是持有机 ID，不给地址（url、path）与 Key。
 */
export async function targets(coda) {
  return (await coda.modelServices.listPhysical()).filter(one => MODEL_APIS.includes(one.kind))
    .map(({ kind, id, name, owner, location, ref, title, local, offline }) => ({ kind, id, holder: owner, name, title, ref, location, local, offline }));
}

const NOTICE = 'coda/model-use-notice';
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
const text = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max;

// 只投影宿主已经收到的 v3 通知；`apis` 说这个版本认哪几种接口，别的接口的通知不在 `services` 里，页面据此知道读没读全。
// 没有型号清单，也不据此判断服务是否已经挂出、授权是否仍然有效。
export async function received(coda, gateway, { author, recipient }) {
  const me = await coda.get({ kind: 'coda/accord@1', id: 'local' });
  const cert = me?.status?.certificate;
  if (!cert?.active || cert.root !== recipient || me.spec.author !== recipient || typeof author !== 'string' || author === recipient
      || !me.status.friends.some(f => f.author === author && f.bound && f.certified && !f.conflict))
    throw new Error('当前身份或好友通道尚未确认');
  const { records, truncated } = await gateway.pages({ kind: NOTICE, author, includeAudience: true });
  const services = [];
  for (const record of records) {
    const { body, audience, version } = record;
    if (record.kind !== NOTICE || record.author !== author || !Array.isArray(audience) || audience.length !== 1 || audience[0] !== recipient) continue;
    const target = body?.target;
    if (body?.v !== 3 || body.capability !== 'model-use' || !uuid(record.id) || body.grantId !== record.id
        || !MODEL_APIS.includes(body.api) || target?.kind !== body.api || !uuid(target.id) || !text(target.holder, 256)
        || !text(body.displayName, 200) || !Number.isSafeInteger(version)
        || (body.scope !== undefined && !(text(body.scope, 64) && /^[0-9a-f]{64}$/.test(body.scope)))) continue;
    if (Object.keys(body).some(k => !['v', 'capability', 'api', 'grantId', 'target', 'displayName', 'scope'].includes(k)) || Object.keys(target).length !== 3) continue;
    services.push({ api: body.api, holder: target.holder, id: target.id, name: body.displayName, version });
  }
  return { services, truncated, apis: MODEL_APIS };
}
