// 可分享的原生模型服务（好友页「模型」候选）。好友模型分享只走宿主原生一条路：授权正本在持有机的 coda/resource-grant@1，
// 签发、改范围、撤销由好友页直调持有机；发现通知（coda/model-use-notice v3）、接收端挂出 models/f-…、网关入站都由宿主原生处理，这里不参与。
export const MODEL_APIS = ['openai-completions', 'openai-responses', 'anthropic-messages'];

/**
 * 空间里三种接口的模型服务（coda.modelServices.listPhysical()），只给显示与定位：`holder` 是持有机 ID，不给地址（url、path）与 Key。
 */
export async function targets(coda) {
  return (await coda.modelServices.listPhysical()).filter(one => MODEL_APIS.includes(one.kind))
    .map(({ kind, id, name, owner, location, ref, title, local, offline }) => ({ kind, id, holder: owner, name, title, ref, location, local, offline }));
}
