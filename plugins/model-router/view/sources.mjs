// 「来源」页签：空间里全部机器的 Sources（上游连接）总览，以及对目标持有机的新建、编辑、测试、拉型号、删除。
// 总览读锚点 status 里的非密摘要；管理动作经 `fetch('coda-view://service/source-admin/…?coda-machine=<持有机>')` 直达持有机的管理服务（页面不经 coda.call 传任何配置）。
// API Key 只存在密码框与这个模块的一个局部变量里：不回显、不进查询串与视图状态，提交保存时就清空（只留在那一次请求体里）；留空保存发 keep，新值发 set，「清除 Key」发 clear。
// 表单底栏左「取消」、右「新建来源」或「保存」，测试与拉型号在正文。保存在途时表单冻结，切持有机、新建、切编辑、取消一律不动它；持有机明确拒绝（4xx）就地报错、留非敏感草稿，
// 结果不明（连不上、超时、5xx）锁住保存，给只读的「核对保存结果」读原持有机现状。删除的二次确认左「取消」、右「删除这条来源」，结果不明的同样先核对。
// 「目标持有机」下拉显示的那台（没选过时是第一次显示的默认那台）就是目标，机器列表变化不会把它换成别的；新建表单在打开那一刻绑定它，之后只随人明确改选到仍在的机器而换（换机清空密码框）。
// 目标从机器列表里消失时，下拉标出它不可用，「新建 Source」、新建、测试、拉型号一律不发，直到它回来或人另选。
// 同一持有机上同一 id 的保存与删除互斥（按持有机 + id 认，别机的同名来源不受影响）。删除一律是条件删除：绑定确认时看到的持有机、id 与配置版本，版本对不上持有机回 409、什么也没动。
// 明确拒绝只证明那一次没写。有未决请求时，原机当前版本必须高于所有未决删除目标，才能零写入保留。
// 总览末尾另有只读的「好友分享」分组：锚点收到的好友模型分享（显示名、协议、型号、来自哪位好友），不能编辑或删除。
// 外来文字（名称、地址、型号、错误）只经 textContent / 文本节点渲染。
import { AUTH_MODES, CAPABILITIES, NON_FINITE, PROTOCOLS, extraBodyProblem, normalizeSource, publicConfig } from '../lib/protocols.mjs';
import { act, empty, fill, h, message, tag } from './dom.mjs';
import { sameJson } from './json.mjs';

export const PROTOCOL_LABELS = {
  'openai-responses': 'OpenAI Responses', 'openai-completions': 'OpenAI Chat', 'anthropic-messages': 'Anthropic Messages',
  'google-gemini': 'Google Gemini', decisions: 'OpenRouter Decisions', 'system-one': 'vLLM-SR System One',
};
// 评测直连流 direct 的请求路径后缀（Gemini 的 <model> 换成型号名，生成端点也认 streamGenerateContent）。
export const SUFFIXES = {
  'openai-completions': '/chat/completions', 'openai-responses': '/responses', 'anthropic-messages': '/messages',
  'google-gemini': '/models/<model>:generateContent', decisions: '/decisions', 'system-one': '/systemone',
};
export const directPath = source => `/v1/records/model-router%2Fsource@1/${source.recordId}/streams/direct${SUFFIXES[source.protocol]}`;

const AUTH_LABELS = { default: '协议默认', bearer: 'Bearer 令牌', header: '自定义请求头', none: '免鉴权' };
const CAP_LABELS = { text: '文本', structured: '结构化', vision: '视觉', decision: '决策' };
// 好友授权（coda/resource-grant@1）按记录 ID 认，记录 ID 由持有机与来源 id 决定：页面查不到有没有授权，删除确认一律提示。
const SHARE_HINT = '作为空间模型服务提供的来源删除后，它登记的服务随之撤下，好友页按它签发的授权一并失效；同 id 重建是新的服务，不继承旧授权。';
const SPACE_HINT = '默认关闭。打开后这条来源登记成本机的空间物理模型服务：和其他空间物理服务一样，本人空间里的各台机器、访客和借出的 Agent 都能看到、能用，也能在好友页按服务签发授权。Key 仍只在持有机本地注入。';
// 作为空间模型服务提供的状态：已提供（服务 ID）、登记中、登记失败的原因或未开；只有 OpenAI Chat / Responses、Anthropic 来源有这个开关。
const spaceTag = source => !PROTOCOLS[source.protocol]?.standard ? null
  : !source.spaceService ? tag('未作为空间服务提供')
  : source.service ? tag(`已提供 · ${source.service}`, 'on')
  : source.serviceError ? tag(`提供失败：${source.serviceError}`, 'warn') : tag('空间服务登记中');
const PREVIEW = 20;
const MAX_MODELS = 200;
const adminUrl = (owner, path) => `coda-view://service/source-admin${path}?coda-machine=${encodeURIComponent(owner)}`;

function adminRequest(owner, path, body) {
  const url = adminUrl(owner, path);
  const options = body === undefined ? { method: 'GET' } : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
  return { url, options };
}
const admin = (owner, path, body) => sendAdmin(adminRequest(owner, path, body));

// 持有机明确回了 4xx 的错误带 refused（什么也没写）；fetch 失败、5xx 都是结果不明。
async function sendAdmin({ url, options }) {
  const response = await fetch(url, options);
  const data = await response.json().catch(() => null);
  if (!response.ok) throw Object.assign(new Error(data?.error?.message ?? `HTTP ${response.status}`), { status: response.status, refused: response.status >= 400 && response.status < 500 });
  return data;
}

const defaultAuth = protocol => { const auth = PROTOCOLS[protocol].auth; return auth.kind === 'bearer' ? 'Authorization: Bearer <Key>' : `${auth.header}: <Key>`; };
const modelsText = ids => `${ids.length} 个型号：${ids.slice(0, PREVIEW).join('、')}${ids.length > PREVIEW ? '…' : ''}`;
const describeTest = result => {
  if (!result.ok) return `连接失败${result.status ? ` · HTTP ${result.status}` : ''} · ${result.latencyMs} 毫秒 · ${result.error}`;
  if (result.checked === 'config') return `配置与鉴权齐备 · ${result.latencyMs} 毫秒（这个协议没有无副作用的探测接口，没有发请求）`;
  return `连接成功 · HTTP ${result.status} · ${result.latencyMs} 毫秒 · ${modelsText(result.models ?? [])}`;
};
const blankForm = () => ({
  editing: false, owner: null, id: '', name: '', protocol: 'openai-completions', baseUrl: '', authMode: 'default', authHeader: '', models: '',
  capabilities: [...PROTOCOLS['openai-completions'].capabilities], headers: '', extraBody: '', enabled: true, spaceService: false, keySet: false, clearKey: false, busy: false, note: null,
});
const keyStatus = value => value === true ? '已配置' : value === false ? '未配置' : '未知';
const formOf = (owner, entry) => ({
  ...blankForm(), editing: true, owner, id: entry.id, name: entry.name, protocol: entry.protocol, baseUrl: entry.baseUrl, authMode: entry.authMode, authHeader: entry.authHeader ?? '',
  models: entry.models.join('\n'), capabilities: [...entry.capabilities], enabled: entry.enabled, spaceService: entry.spaceService === true, keySet: typeof entry.keySet === 'boolean' ? entry.keySet : undefined, saved: entry, revision: entry.configRevision,
  headers: Object.keys(entry.headers ?? {}).length ? JSON.stringify(entry.headers, null, 2) : '', extraBody: Object.keys(entry.extraBody ?? {}).length ? JSON.stringify(entry.extraBody, null, 2) : '',
});
// 决定「测试 / 拉型号」连的是哪里的字段：协议、地址、鉴权与普通请求头（规整后比较）。
const connectionOf = config => JSON.stringify([config.protocol, config.baseUrl.trim().replace(/\/+$/, ''), config.authMode, config.authMode === 'header' ? (config.authHeader ?? '').trim().toLowerCase() : '',
  Object.entries(config.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]).sort()]);
// 核对保存结果：提交的配置经持有机保存时的同一个 normalizeSource 得出应存下的公开配置，与读回条目的公开配置比较内容（不含 keySet、版本与运行信息）；
// 提交的配置规整不了（持有机会拒绝）或没有这条，都算不一致。0.8.0 之前的持有机读回的条目没有 spaceService，即关闭。
const sameConfig = (sent, entry) => {
  const { source } = normalizeSource(sent);
  return Boolean(source && entry) && sameJson(publicConfig(source), { spaceService: false, ...publicConfig(entry) });
};
const jsonObject = (text, label) => {
  if (!text.trim()) return {};
  let value;
  try { value = JSON.parse(text); } catch { throw new Error(`${label} 不是合法的 JSON`); }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} 须为 JSON 对象`);
  return value;
};

// nodes()：已知节点（{ owner, name, local }）；sources()：锚点 status 里全空间的 Source 摘要；refresh()：重读锚点 status 并重画。
export function createSources({ nodes, sources, refresh }) {
  const parts = { overview: h('section'), manage: h('section'), form: h('div', { class: 'card form' }) };
  const root = h('div', { class: 'sources' }, parts.overview, parts.manage);
  const lists = new Map(), results = new Map(), confirming = new Map(), copied = new Map(), expanded = new Set();   // 持有机 → 它的管理列表；Source → 已见配置版本与最近一次测试或拉型号；等二次确认的删除（持有机/id → 打开确认时那一版的快照，刷新换了版本也不换绑）；复制结果；展开着的直连信息（记录 ID，重画后保持展开）
  const kept = new Map();       // 持有机/id → 点过「保留此来源」的 { owner, id, name, configRevision, read }（read：name 来自哪一次读取）：目录里没有它的卡片时，总览上方留着它的编辑入口（只在本页内存里），删掉才撤
  const removed = new Map();    // 持有机/id → 条件删除成功时的读取序号与已删版本
  const opening = new Map();    // 持有机/id → 在途编辑读取的标记；删除这一条开始时作废，读回来也不挂表单（别机的、之后新发的读取不受影响）
  const deleting = new Map();   // 持有机/id → 未结案的删除 { state: 'busy' | 'unknown' | 'checking' | 'remains' | 'confirm', source: { owner, id, name, revision }, again?, error?, sent?, refusedStatus?, pendingRevision?, clean?, asked? }；不依赖总览里还有没有这条
  // sent：最近一次发出的配置版本；refusedStatus：最近一次明确拒绝的 HTTP 状态码；pendingRevision：结果不明的删除中最高的目标版本。
  // clean：核对到「每次删除都被明确拒绝、原持有机上有更新版本」。
  let target = null, form = null, note = null, active = false, secret = '', epoch = 0;   // epoch：表单实例序号，打开新建、编辑、关闭或切换目标持有机时加一；迟到的异步结果只在序号没变时才写回表单
  // 密码框建一次反复用：重画表单不丢输入，也不把 Key 放进任何属性。
  const keyBox = h('input', { type: 'password', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'API Key', oninput: event => { if (form && !frozen()) { secret = event.target.value; draftChanged(); } } });
  const wipe = () => { secret = ''; keyBox.value = ''; };

  // 「来源」页签第一次实际显示出可选机器时才定下默认那台（优先本机），之后不随列表变；没打开前的后台绘制不定、也不据此发请求。
  const chosen = () => { const list = nodes(); if (active) target ??= (list.find(node => node.local) ?? list[0])?.owner ?? null; return target; };
  const present = owner => nodes().some(node => node.owner === owner);
  const seen = new Map();   // 持有机 → 画下拉时见过的名字：它消失后仍按名字说
  const nameOf = owner => nodes().find(node => node.owner === owner)?.name ?? seen.get(owner) ?? owner;
  const rowKey = source => `${source.owner}/${source.id}`;
  const keyUsed = () => form.authMode !== 'none' && secret !== '';
  // 表单的写阶段：saving 在途、unknown 结果不明、checking 核对中。有写阶段时表单冻结，切持有机、新建、切编辑都不动它。
  const locked = () => Boolean(form?.phase);
  const editingOf = source => form?.editing && form.owner === source.owner && form.id === source.id;
  // 正在保存（含结果不明、核对中）的那条：按提交时的持有机与 id 认。
  const savingKey = () => (form?.phase ? `${form.sent.owner}/${form.sent.config.id}` : null);
  const formKey = () => `${formOwner()}/${form.id.trim()}`;
  // 新建表单绑定的持有机已不在机器列表里（编辑表单照旧绑定来源自己的持有机）。
  const lost = () => Boolean(form && !form.editing && !present(form.owner));
  const listed = () => [...nodes()].sort((a, b) => Number(b.local) - Number(a.local) || a.name.localeCompare(b.name));
  const nodesKey = () => JSON.stringify(listed().map(node => [node.owner, node.name, node.local]));
  let drawnNodes = '';   // 上次画管理区时的机器列表：只在它变了时重画

  let reads = 0;   // 管理列表与核对删除共用的读取发出序号
  const latest = new Map();   // 持有机 → 决定读取状态的序号（已发出的管理读取与成功的删除核对取较新者）
  // 只返回本次读取的成败。核对保存与打开编辑成功读到后按原机已采纳的列表找条目，失败时不拿旧条目代替。
  async function loadList(owner) {
    const seq = ++reads;
    latest.set(owner, seq);
    lists.set(owner, { ...lists.get(owner), state: 'loading' }); drawManage();
    if (deleting.size) drawOverview();
    let read;
    try { record(owner, seq, (await admin(owner, '/sources')).sources); read = { state: 'ok' }; } catch (error) { read = { state: 'error', error: message(error) }; }
    if (read.state === 'error' && latest.get(owner) === seq) Object.assign(lists.get(owner), read);
    drawOverview(); drawManage();
    return read;
  }
  // 记下对原持有机的一次成功读取（管理列表或核对删除）：管理列表的条目只换成发出得更晚的读取（seq：条目来自哪一次读取），更早发出的晚到不覆盖；
  // 条件删除回执前发出的读取只采纳比已删版本更新的那一条。采纳了就同步这台上的保留项。
  function record(owner, seq, items) {
    if (!lists.has(owner)) lists.set(owner, {});
    const list = lists.get(owner);
    if (list.seq > seq) return;
    Object.assign(list, { seq, items: items.filter(item => {
      const deletion = removed.get(`${owner}/${item.id}`);
      return !deletion || seq > deletion.seq || item.configRevision > deletion.revision;
    }) });
    if (seq >= (latest.get(owner) ?? 0)) {
      latest.set(owner, seq);
      Object.assign(list, { state: 'ok', error: undefined });
    }
    // 只有见到该版本后发出的读取才能确认缺项。被条件删除过滤的旧条目不算原机缺项。
    const ids = new Set(items.map(item => item.id));
    for (const [key, result] of results) {
      if (result.owner !== owner || result.state === 'gone' || ids.has(result.id)) continue;
      if (seq > result.seenSeq) invalidate(key, result);
    }
    for (const item of list.items) observeKey(resultFor(item, owner), item.keySet, seq);
    settle(owner, list.items, seq);
  }
  // 用原持有机读回的配置列表同步这台上的保留项：有就换成当前名称，明确没有就撤掉入口。只认比它的名称所依据的读取更晚发出的（读失败不到这里，点保留不算读取）。
  function settle(owner, items, seq) {
    for (const [key, item] of kept) {
      if (item.owner !== owner || seq <= item.read) continue;
      const entry = items.find(each => each.id === item.id);
      if (!entry) kept.delete(key); else Object.assign(item, { name: entry.name, configRevision: entry.configRevision, read: seq });
    }
  }
  // 未决保存的提示和入口共用同一判断。目录已经领先时，旧读取不能另开入口。
  function canTestPending(entry, published) {
    if (!resultFor(entry, form.sent.owner)) return false;
    return !published || (Number.isSafeInteger(published.configRevision) && published.configRevision > 0
      && published.configRevision <= entry.configRevision);
  }
  // 持有机上已有、目录（锚点 status.sources）还没列出的来源，按持有机 + id 认：保留过的，加上最近读到的各持有机配置列表里的（持有机先存配置再发布目录，发布可能失败）。
  // 列表条目的持有机取读的是哪台，不看条目自带字段；目录补上后就不再列出。名称用同一持有机 + id 最近一次有效读取的：按读取的发出序号比保留项的名称
  // （取自核对删除那次读取，之后由更新的列表读取同步）与列表留着的条目（读取失败时是上次成功读取的）谁更新。
  function unlisted() {
    const all = sources(), found = new Map(kept);
    for (const [owner, list] of lists) for (const item of list.items ?? []) {
      const key = `${owner}/${item.id}`, held = kept.get(key);
      const { name, configRevision } = held?.read > list.seq ? held : item;
      found.set(key, { owner, id: item.id, name, configRevision, stale: list.state === 'error' && latest.get(owner) > list.seq });
    }
    return [...found.values()].filter(item => {
      const key = rowKey(item), published = all.find(source => rowKey(source) === key);
      if (!published) return true;
      // 保存未决时，原机已读到新版而目录仍是旧卡。沿用已存来源的操作资格，目录追平就交回卡片。
      return key === savingKey() && form.phase !== 'saving' && lists.get(item.owner).seq > form.sent.read
        && published.configRevision !== item.configRevision && canTestPending(item, published);
    });
  }
  const reread = owner => Promise.all([loadList(owner), refresh()]);

  async function copy(text, key) {
    try { await globalThis.navigator.clipboard.writeText(text); copied.set(key, { ok: true, text: '已复制' }); } catch { copied.set(key, { ok: false, text: '这里不能自动复制，请选中上面的文字手动复制' }); }
    drawOverview();
  }

  // ——— 已保存 Source 的快捷动作（发往它的持有机） ———
  // 原机读取与目录共用已见的最高版本。新版接替旧请求，落后入口既拿不到结果也不能发起请求。
  const checkHint = '配置版本落后或未知，请刷新目录并在原持有机上点「重新读取」核对。';
  // 换掉请求对象，只留失效的版本。旧目录重画或同版回包都不能恢复操作资格。
  function invalidate(key, { owner, id, revision }) {
    results.set(key, { owner, id, revision, state: 'gone' });
  }
  // 条件写入的 409 只否定提交的那一版，回执迟到时保留已观察到的新版及其探测。
  function rejectRevision(key, revision) {
    const result = results.get(key);
    if (result && result.revision === revision) invalidate(key, result);
  }
  // 目录只在同版布尔值翻转时推进，重画、撤下回显不覆盖原机读取。翻转前发出的列表也不能倒推。
  function observeKey(result, value, seq) {
    if (!result || typeof value !== 'boolean') return result;
    const { keys } = result, directory = seq === undefined;
    const first = directory ? keys.directory === undefined : !keys.read && keys.directorySeq === undefined;
    const changed = keys.current !== undefined && keys.current !== value;
    if (directory) {
      if (keys.directory === value) return result;
      keys.directory = value;
      if (changed) keys.directorySeq = reads;
    } else {
      if (seq <= keys.directorySeq) return result;
      keys.read = true;
    }
    // 首次冲突仍待核对。目录后到时保留原机值和探测；原机后到时作废基于旧目录值的探测。
    keys.conflict = first && changed;
    if (directory && keys.conflict) return result;
    keys.current = value;
    if (changed) return resetProbes(rowKey(result), result.revision);
    return result;
  }
  // 持有机先改 Key 再写配置。同版仍可按 id 重测，但目录重发也无法证明 lastError 属于当前凭据。
  function resetProbes(key, revision) {
    const result = results.get(key);
    if (result?.revision !== revision || result.state === 'gone') return;
    const { owner, id, seenSeq, keys } = result;
    const current = { owner, id, revision, seenSeq, keys, hideLastError: true };
    results.set(key, current);
    if (editingOf(result) && form.revision === revision && (form.note?.probe === 'saved' || form.busy?.saved)) {
      form.note = null;
      form.busy = false;
    }
    return current;
  }
  function resultFor(source, owner = source.owner, saved = false) {
    const { id, configRevision: revision } = source;
    if (!Number.isSafeInteger(revision) || revision < 1) return;
    const key = rowKey({ owner, id }), result = results.get(key);
    if (result?.revision === revision) {
      if (result.state === 'gone') return;
      if (!saved) return result;
    }
    if (result && result.revision > revision) return;
    const current = { owner, id, revision, seenSeq: reads, keys: {} };
    results.set(key, current);
    return current;
  }
  const checkAction = (result, kind) => async event => {
    if (!event.currentTarget.isConnected || !result || result.state === 'loading') return;
    const key = rowKey(result), { owner, id } = result;
    if (results.get(key) !== result) return;
    const pending = kind === 'test' && key === savingKey();
    const mine = { ...result, kind, state: 'loading' };
    results.set(key, mine); drawOverview();
    try {
      const data = await admin(owner, kind === 'test' ? '/sources/test' : '/sources/models', { id });
      mine.text = kind === 'test' ? describeTest(data) : modelsText(data.ids);
      if (pending) mine.text += '（按 id 测试持有机当时的配置，不能确认具体版本、本次保存或 Key 变更是否生效）';
      mine.ok = kind === 'test' ? data.ok : true;
    } catch (error) { mine.ok = false; mine.text = `${kind === 'test' ? '测试' : '拉取型号'}失败：${message(error)}`; }
    if (results.get(key) !== mine) return;
    mine.state = 'ok';
    drawOverview();
  };
  // 删除在途时确认与进度留在原处、取消与删除都锁着；明确拒绝写「没有删除」，结果不明的先核对原持有机上还有没有它。
  function gone(source, text, deletedRevision = Infinity) {
    if (editingOf(source) && form.revision <= deletedRevision) { form = null; epoch++; wipe(); }
    const key = rowKey(source);
    kept.delete(key);
    const list = lists.get(source.owner);
    // 条件删除的成功回执可能晚于同 ID 重建后的读取。核对确认缺项时则整条撤下。
    const newer = list?.items?.find(item => item.id === source.id && item.configRevision > deletedRevision);
    if (newer) text = `已删除「${source.name}」的第 ${deletedRevision} 版。收到回执前，已从 ${nameOf(source.owner)} 读到「${newer.name}」（${source.id}，配置第 ${newer.configRevision} 版）`;
    else if (list?.items) list.items = list.items.filter(item => item.id !== source.id);
    note = { kind: 'ok', text };
  }
  async function remove(source) {
    const key = rowKey(source);
    if (deleting.has(key) || savingKey() === key) return;
    const mine = { state: 'busy', source: { owner: source.owner, id: source.id, name: source.name, revision: source.configRevision } };
    deleting.set(key, mine); opening.delete(key); draw();
    await send(key, mine);
  }
  // 核对到配置仍在后，由人在「待核对的删除」里看着当前目标显式确认再删：仍只按原持有机 + id 发；这次的失败（含明确拒绝）一律回到待核对，可以继续核对。
  // asked：这次打开的再删确认（打开那刻的持有机、id、名称与版本）；取消或重新打开后，旧确认的按钮对不上它就不发。
  async function again(key, mine, asked) {
    if (deleting.get(key) !== mine || mine.state !== 'confirm' || mine.asked !== asked) return;
    Object.assign(mine, { state: 'busy', again: true, asked: null, source: asked }); drawOverview();
    await send(key, mine);
  }
  // 首次删除与再删共用：只发 target（持有机 + id + 确认时的配置版本），不带顶层 id，旧版持有机收到会拒绝而不是无条件删；缺版本就不发。
  async function send(key, mine) {
    const { source } = mine;
    Object.assign(mine, { sent: source.revision, clean: false });
    let done = false;
    try {
      if (!Number.isSafeInteger(source.revision) || source.revision < 1) throw Object.assign(new Error('不知道确认的是哪一版配置，刷新或核对后再删'), { refused: true });
      await admin(source.owner, '/sources/delete', { target: { id: source.id, expectedRevision: source.revision } });
      deleting.delete(key); confirming.delete(key); done = true;
      removed.set(key, { seq: ++reads, revision: source.revision });
      if (!(results.get(key)?.revision > source.revision)) invalidate(key, source);
      gone(source, `已删除「${source.name}」（${nameOf(source.owner)}）`, source.revision);
    } catch (error) {
      mine.refusedStatus = error.refused ? error.status : undefined;
      const hint = error.status === 404
        ? `这次请求没有删除「${source.name}」。请在「管理来源」选中原持有机 ${nameOf(source.owner)}，点「重新读取」核对来源是否还在。按版本删除要求持有机的模型路由插件为 0.4.1 或更高版本。${mine.pendingRevision ? '之前的删除结果仍未知，请点「核对删除结果」。' : ''}`
        : null;
      if (error.status === 409) {
        rejectRevision(key, source.revision);
        Object.assign(mine, { state: 'unknown', error: `没有删除：${nameOf(source.owner)} 上的「${source.id}」已不是确认时的配置第 ${source.revision} 版（被更新或重建过），这次什么也没动。${mine.pendingRevision ? '之前结果不明的那次删除仍未决，' : ''}先核对看清现在的这条，要删再确认` });
      } else if (error.refused && !mine.again) { deleting.delete(key); confirming.delete(key); note = { kind: 'error', text: hint ?? `没有删除「${source.name}」：${message(error)}` }; }
      else {
        if (!error.refused) {
          mine.pendingRevision = Math.max(mine.pendingRevision ?? 0, source.revision);
          resetProbes(key, source.revision);
        }
        Object.assign(mine, { state: 'unknown', error: hint ?? `${error.refused ? '没有删除' : '删除结果未知'}：${message(error)}。先核对 ${nameOf(source.owner)} 上还有没有这条来源，确认前不能再删` });
      }
    }
    draw();
    if (done) await reread(source.owner);
  }
  // 只读核对：读原持有机上的实际配置（不看总览目录里还有没有这条）。持有机删除时先撤目录记录、再删本地配置与 Key，
  // 配置仍在时先留在「待核对的删除」里，读到已没有才自动结案。
  async function verifyDelete(key) {
    const mine = deleting.get(key), source = mine?.source;
    if (mine?.state !== 'unknown' && mine?.state !== 'remains') return;
    mine.state = 'checking'; drawOverview();
    const seq = ++reads;   // 与列表读取同一套发出序号：成功读到的同样记进管理列表，与列表读取按发出先后比谁更新
    let list;
    try { list = (await admin(source.owner, '/sources')).sources; } catch (error) { mine.error = `核对失败：读不到 ${nameOf(source.owner)} 的配置（${message(error)}），${mine.pendingRevision ? '删除结果仍未知' : '尚未确认当前配置'}，可以再核对`; }
    if (deleting.get(key) !== mine) return;
    if (!list) { mine.state = 'unknown'; drawOverview(); return; }
    record(source.owner, seq, list);
    const entry = lists.get(source.owner).items.find(item => item.id === source.id);   // 核对之后发出的有效读取已先回来时以它为准，不拿这次更早的结果断言
    if (entry) {
      const clean = mine.refusedStatus && !mine.pendingRevision && Number.isSafeInteger(entry.configRevision) && entry.configRevision >= mine.sent;
      Object.assign(mine, { state: 'remains', clean, source: { ...source, name: entry.name, revision: entry.configRevision }, error: null });
      drawOverview(); drawManage(); return;   // 这次读取已记进管理列表：管理区的条数与总览入口一起更新
    }
    deleting.delete(key); confirming.delete(key);
    gone(source, `核对结果：${nameOf(source.owner)} 上已没有「${source.name}」`);
    draw();
    await reread(source.owner);
  }
  // 持有机串行校验版本，同 ID 重建也只会升版。核对后若又发起列表读取，等它成功再判断，不凭失败前的缓存放行。
  function deleteOptions(item) {
    const { source, pendingRevision } = item;
    if (item.state !== 'remains') return { source: item.asked ?? source, text: item.state === 'confirm' ? null : item.error };
    const { owner, id } = source, list = lists.get(owner), entry = list.items.find(each => each.id === id);
    // 明确拒绝只说明当次没写。保留出口照旧，再删目标按原机最近一次有效读取认。
    if (item.clean && !entry) return { text: `最近一次读取 ${nameOf(owner)} 上已没有「${source.name}」（${id}），不能再次删除。`, allowKeep: true };
    if ((!item.clean && latest.get(owner) > list.seq) || !Number.isSafeInteger(entry?.configRevision)) {
      return { text: '最近的读取未能确认这条来源的版本，请重新核对删除结果。', allowKeep: item.clean };
    }
    const { name, configRevision: revision } = entry;
    const current = { owner, id, name, revision };
    if (item.clean) {
      const refusal = item.refusedStatus === 409 ? '持有机按版本拒绝了这次删除，配置与 API Key 都没动' : `持有机拒绝了这次删除（HTTP ${item.refusedStatus}），这次请求没有删除任何东西`;
      const change = revision === item.sent ? '' : `，不是确认删除时的第 ${item.sent} 版`;
      return { source: current, allowKeep: true,
        text: `核对结果：${nameOf(owner)} 上「${name}」（${id}）现在是配置第 ${revision} 版${change}；${refusal}。可以点「保留此来源」结束这次删除，或点「再次删除…」确认后删第 ${revision} 版` };
    }
    const allowKeep = pendingRevision && revision > pendingRevision;
    const text = `核对结果：${nameOf(owner)} 上「${name}」（${id}，配置第 ${revision} 版）` + (allowKeep
      ? `仍在。此前的删除结果仍不明。旧请求的版本条件最高只到第 ${pendingRevision} 版，不会删除这一版。可以保留此来源，或再次确认删除当前版本。`
      : '的配置仍在，删除未完成（目录里的条目可能已撤下）。可以再核对，或点「再次删除…」确认后再删这一条');
    return { source: current, text, allowKeep };
  }
  // 保留只解除这条删除的冻结，已开的编辑表单仍带打开时的版本保存。
  // 点保留本身不读：按这台已有的最新有效读取（核对或之后发出的列表读取）认，那时已确认没有这条就按已删除撤下入口，不报保留。
  async function keep(key, mine) {
    if (deleting.get(key) !== mine || mine.state !== 'remains') return;
    const { owner, id } = mine.source, list = lists.get(owner), entry = list.items.find(item => item.id === id);
    if (!deleteOptions(mine).allowKeep) return;
    deleting.delete(key); confirming.delete(key);
    if (!entry) gone(mine.source, `没有保留：最近一次读取 ${nameOf(owner)} 上已没有「${mine.source.name}」（${id}），这次删除没有删除任何东西`);
    else {
      kept.set(key, { owner, id, name: entry.name, configRevision: entry.configRevision, read: list.seq });   // 目录里可能还没有它的卡片：留编辑入口，点了才从原持有机读当前配置
      note = { kind: 'ok', text: `已结束删除，保留 ${nameOf(owner)} 上的「${entry.name}」（${id}，配置第 ${entry.configRevision} 版）：${mine.clean ? '这次没有删除任何东西' : '此前的删除结果仍不明，旧请求的版本条件不会匹配这一版'}` };
    }
    draw();
    await reread(owner);
  }
  async function edit(source) {
    const key = rowKey(source), ticket = {};
    if (locked() || deleting.has(key)) return;
    const mine = ++epoch;
    opening.set(key, ticket);
    const read = await loadList(source.owner);
    const live = opening.get(key) === ticket;
    if (live) opening.delete(key);
    if (!live || mine !== epoch || locked()) return;
    const entry = read.state === 'ok' && lists.get(source.owner).items.find(item => item.id === source.id);
    if (!entry) { note = { kind: 'error', text: read.error ? `读不到 ${nameOf(source.owner)} 上的配置：${read.error}` : `${nameOf(source.owner)} 上没有读到「${source.name}」的配置` }; draw(); return; }
    target = source.owner; form = formOf(source.owner, entry); note = null; wipe();
    draw();
  }

  // ——— 表单 ———
  const formOwner = () => form.owner;
  const lostText = () => `${nameOf(form.owner)} 已不在机器列表里（离线、移除或卸载了模型路由）：新建、测试与拉取型号都不会发出。等它回来，或在上面「目标持有机」里明确另选一台（另选会清空已填的 API Key，其余草稿保留）`;
  function configOf() {
    const models = form.models.split(/[\n,，]/).map(item => item.trim()).filter(Boolean);
    return {
      id: form.id.trim(), name: form.name, protocol: form.protocol, baseUrl: form.baseUrl, authMode: form.authMode, ...(form.authMode === 'header' ? { authHeader: form.authHeader.trim() } : {}),
      models, headers: jsonObject(form.headers, 'headers'), extraBody: jsonObject(form.extraBody, 'extraBody'), capabilities: form.capabilities, enabled: form.enabled,
      // 只在打开时才写：关着就是默认值，旧版持有机也认得这份配置。
      ...(form.spaceService && PROTOCOLS[form.protocol].standard ? { spaceService: true } : {}),
    };
  }
  function keyFields() {
    if (form.clearKey && keyUsed()) throw new Error('不能同时清除 Key 和设置新 Key');
    if (form.clearKey) return { apiKeyAction: 'clear' };
    return keyUsed() ? { apiKeyAction: 'set', apiKey: secret } : { apiKeyAction: 'keep' };
  }
  const refuse = text => { form.note = { kind: 'error', text }; drawForm(); };

  // 表单的异步结果（保存、测试、拉型号）按发起时的 epoch 对账：表单已被换掉、关掉或换了目标持有机，就不再改写当前这张表单，也不清它的密码框。
  // 保存在途时切换表单的路径都被锁住，不会有别的表单；提交时就清掉密码框与 secret：Key 原文只在这一次请求体里。新 Key 被明确拒绝后，rekey 跟随这份草稿，后续免鉴权或清除 Key 被拒也不能解除。
  async function submit() {
    if (form.busy || frozen()) return;
    if (lost()) { drawForm(); return; }   // 只重画出提示，不留一条目标回来后过时的错误
    if (deleting.has(formKey())) { refuse(`${nameOf(formOwner())} 上「${form.id.trim()}」的删除还没结案，先等删除完成或核对删除结果`); return; }
    if (form.rekey && !keyUsed() && !form.clearKey && form.authMode !== 'none') { refuse('上次提交的 API Key 已清除，请重新填写后再保存；不改 Key 就点「取消」重新打开'); return; }
    // 请求与核对共用这一次取得的非密配置；extraBody 里的非有限数字发出去会被静默写成 null（持有机收 null），就地拒绝、不发。headers 的值须为字符串，照原路径由持有机拒绝。
    let config, body;
    try {
      config = configOf();
      const problem = extraBodyProblem(config.extraBody, { preflight: true });
      if (problem === NON_FINITE) throw new Error(`extraBody ${problem}（如超出范围的 1e400），发出去会被改成 null；改成有限数字或 null 后再保存`);
      if (problem) throw new Error(`保存失败：extraBody ${problem}`);
      body = { ...config, ...keyFields(), ...(form.editing ? { expectedRevision: form.revision } : { createOnly: true }) };
    } catch (error) { refuse(message(error)); return; }
    const own = form, owner = formOwner(), editing = form.editing, action = body.apiKeyAction;
    let request;
    try { request = adminRequest(owner, '/sources', body); }
    catch { refuse('保存请求构造失败，未发出，请检查配置后再保存'); return; }
    own.sent = { owner, editing, action, config, revision: form.revision, read: reads };
    own.phase = 'saving'; own.note = null; own.conflict = null;
    opening.clear();   // 保存一开始，此前发出的编辑读取都作废：晚到的回包不挂表单，也不清这次保存的提示与草稿
    wipe();
    draw();
    try {
      const saved = await sendAdmin(request);
      resultFor({ id: config.id, configRevision: saved.configRevision }, owner, true);
      note = { kind: 'ok', text: `已${editing ? '保存' : '新建'}「${saved.name}」到 ${nameOf(owner)}（配置第 ${saved.configRevision} 版）` };
      form = null;
      draw();
      await reread(owner);
    } catch (error) {
      if (error.refused) {
        if (action === 'set') own.rekey = true;
        const text = `保存失败：${message(error)}${action === 'set' ? '；提交的 API Key 已清除，请重新填写' : ''}`;
        if (error.status === 409 && body.expectedRevision !== undefined) {
          rejectRevision(savingKey(), body.expectedRevision);
          own.conflict = text;
        } else own.note = { kind: 'error', text };
        own.phase = undefined;
      } else {
        if (editing && action !== 'keep') resetProbes(savingKey(), own.revision);
        own.phase = 'unknown';
        own.note = { kind: 'error', text: `保存结果未知：${message(error)}。可能已经写入，先核对 ${nameOf(owner)} 上的现状，确认前不能再保存` };
      }
      draw();
    }
  }
  // 只读核对：读原持有机上的这条来源（读到的列表也记进管理列表，目录还没列出的由总览上方给出入口），公开配置与 Key 分开说。
  // keep：新版也可能来自别处修改或同 id 重建。公开配置一致时只陈述可见状态，不能据此确认本次保存。
  // 列表读取可以先于排队的保存返回。新建时没读到、编辑时还在原版本，都不能据此解锁重发。
  // 设置或清除 Key 的：keySet 只说明有没有 Key，新版本加相同公开字段证明不了换的是这次的 Key，版本没变也证明不了 Key 没动（配置写下前 Key 就可能已变）。
  async function verifySave() {
    const own = form;
    if (own?.phase !== 'unknown') return;
    const { owner, editing, action, config, revision } = own.sent;
    own.phase = 'checking'; draw();
    const read = await loadList(owner);
    if (form !== own || own.phase !== 'checking') return;
    if (read.state === 'error') {
      own.phase = 'unknown'; own.note = { kind: 'error', text: `核对失败：读不到 ${nameOf(owner)} 的配置（${read.error}），保存结果仍未知，可以再核对` };
      draw(); return;
    }
    const entry = lists.get(owner).items.find(item => item.id === config.id) ?? null;
    const where = nameOf(owner), same = sameConfig(config, entry);
    if (editing ? action === 'keep' && entry?.configRevision <= revision : !entry) {
      own.phase = 'unknown';
      const current = editing ? `「${config.id}」是配置第 ${entry.configRevision} 版（打开时是第 ${revision} 版）` : `还没读到「${config.id}」`;
      own.note = { kind: 'error', text: `核对结果：${where} 上${current}。暂未看到这次保存的结果，可以再核对。` };
    } else if (action === 'keep' && !same) {
      own.phase = undefined;
      own.note = { kind: 'error', text: `核对结果：${where} 上的「${config.id}」${entry ? `是配置第 ${entry.configRevision} 版，与这次提交的不一致` : '已不在了'}，没法确认这次保存；草稿留着，再保存会被持有机拒绝，不会覆盖别处的修改` };
    } else {
      own.phase = 'unknown';
      const configFacts = !entry ? `${where} 上已没有「${config.id}」`
        : `公开配置：${where} 上的「${config.id}」是配置第 ${entry.configRevision} 版${editing ? (entry.configRevision === revision ? '（与打开表单时相同）' : `（打开表单时是第 ${revision} 版）`) : ''}，公开字段${same ? '与这次提交的一致' : '与这次提交的不一致'}`;
      if (action === 'keep' && editing) {
        const comparison = own.keySet === undefined || typeof entry.keySet !== 'boolean' ? '无法核实 Key 配置状态是否变化'
          : own.keySet === entry.keySet ? 'Key 配置状态一致' : 'Key 配置状态已变化';
        own.note = { kind: 'error', text: `核对结果：${configFacts}；Key：打开时${keyStatus(own.keySet)}，当前${keyStatus(entry.keySet)}，${comparison}。无法确认是谁写入了这一版，也无法核实 Key 原值。这次保存仍未决，可以再核对，或点「取消」放弃草稿。` };
      } else {
        const facts = entry ? `${configFacts}；Key：持有机显示${keyStatus(entry.keySet)}` : configFacts;
        own.note = { kind: 'error', text: action === 'keep'
          ? `核对结果：${facts}。这条来源可能早已存在，这次新建仍未确认。可以再核对，或点「取消」放弃草稿、保留现有配置。如需修改，请重新打开编辑。`
          : !entry ? `核对结果：${facts}。这次保存仍未决。`
          : `核对结果：${facts}。仅凭 Key 配置状态无法确认本次${action === 'set' ? '设置' : '清除'}是否生效，版本没变也不能说明 Key 没动过，这次保存仍未决。可以再核对，或点「取消」放弃草稿。` };
      }
    }
    draw();
  }
  function cancel() {
    if (form?.phase === 'saving' || form?.phase === 'checking' || form?.busy) return;
    form = null; epoch++; wipe(); draw();
  }
  // 按 id 探测时，发出和接收都按打开编辑时的版本核对。临时探测直接使用草稿。
  const staleProbeHint = '打开时的来源配置已过期或无法确认，请重新打开编辑核对。';
  function formKeys() {
    const result = form.editing && results.get(formKey());
    if (result && result.revision === form.revision) return result.keys;
  }
  async function probe(kind) {
    if (form.busy || frozen()) return;
    if (lost()) { drawForm(); return; }   // 只重画出提示，不留一条目标回来后过时的错误
    let request, saved;
    try {
      const config = configOf();
      // 打开时有 Key 的表单即使后来读到缺 Key，也仍由原机按 id 回答，不把草稿当作已存配置。
      if (form.editing && (form.keySet || formKeys()?.current) && !form.clearKey && !keyUsed() && form.authMode !== 'none') {
        saved = form.saved;
        if (connectionOf(config) !== connectionOf(saved)) { refuse('修改连接配置后测试请先保存，或填入临时 API Key'); return; }
        if (!resultFor(saved, form.owner)) { refuse(staleProbeHint); return; }
        request = { id: saved.id };
      } else request = { source: config, ...(keyUsed() ? { apiKey: secret } : {}) };
    } catch (error) { refuse(message(error)); return; }
    const own = form, mine = epoch, owner = formOwner(), what = kind === 'test' ? '测试' : '拉取型号';
    const pending = { kind: 'info', text: kind === 'test' ? '测试中…' : '拉取中…', saved: Boolean(saved) };
    own.busy = pending; own.note = pending; drawForm();
    let result;
    try {
      const data = await admin(owner, kind === 'test' ? '/sources/test' : '/sources/models', request);
      result = kind === 'test' ? { kind: data.ok ? 'ok' : 'error', text: describeTest(data) }
        : { kind: 'ok', text: `已回填 ${Math.min(data.ids.length, MAX_MODELS)} 个型号${data.ids.length > MAX_MODELS ? `（上游共 ${data.ids.length} 个，配置至多 ${MAX_MODELS} 个）` : ''}`, models: data.ids.slice(0, MAX_MODELS).join('\n') };
    } catch (error) { result = { kind: 'error', text: `${what}失败：${message(error)}` }; }
    if (own.busy !== pending) return;
    own.busy = false;
    if (own.note === pending) {
      if (mine !== epoch) own.note = null;
      else if (saved && !resultFor(saved, owner)) own.note = { kind: 'error', text: staleProbeHint };
      else if (pending.stale) own.note = null;
      else {
        own.note = { kind: result.kind, text: result.text, probe: saved ? 'saved' : 'draft' };
        if (result.models !== undefined && result.models !== own.models) {
          own.models = result.models;
          opening.clear();
        }
      }
    }
    if (form === own) drawForm();
  }

  // 只标记在途探测，不留输入快照。已显示的探测结论就地清掉，输入时不重画表单。
  let formNotice;
  function draftChanged() {
    opening.clear();   // 等待打开其他来源时继续输入，仍更新列表，但不再用迟到的读取替换当前草稿
    if (form.busy && form.note) form.note.stale = true;
    if (form.note?.probe) {
      form.note = null;
      formNotice.textContent = '';
      formNotice.hidden = true;
    }
  }
  const input = key => event => {
    if (frozen()) return;
    form[key] = event.target.value;
    draftChanged();
  };
  // 有写阶段、或这条编辑中的来源正在删除（含结果不明）时，控件都禁用，处理函数也不收：表单冻结，删除的回包不会清掉之后才写的草稿。
  const frozen = () => Boolean(form.phase) || (form.editing && deleting.has(formKey()));
  const field = (label, control, hint) => h('label', { class: 'field' }, h('span', { class: 'secondary small' }, label), control, hint ? h('span', { class: 'secondary small' }, hint) : null);
  const text = (key, label, extra = {}) => h('input', { type: 'text', value: form[key], 'aria-label': label, autocomplete: 'off', disabled: frozen(), oninput: input(key), ...extra });
  const area = (key, label, placeholder) => h('textarea', { rows: 3, placeholder, spellcheck: 'false', 'aria-label': label, disabled: frozen(), oninput: input(key) }, form[key]);
  const pick = (value, options, label, onchange) => h('select', { 'aria-label': label, disabled: frozen(), onchange: event => { if (!frozen()) { onchange(event.target.value); draftChanged(); } drawForm(); } }, options.map(([key, name]) => h('option', { value: key, selected: key === value }, name)));
  const box = (checked, name, onchange, label) => h('label', { class: 'check' }, h('input', { type: 'checkbox', checked, 'aria-label': label ?? name, disabled: frozen(), onchange: event => { if (!frozen()) { onchange(event.target.checked); draftChanged(); } drawForm(); } }), name);

  function authNote() {
    if (form.authMode === 'none') return '免鉴权：不带任何凭据，适合本地服务。';
    if (form.authMode === 'default') return `协议默认鉴权：${defaultAuth(form.protocol)}`;
    return form.authMode === 'bearer' ? '鉴权头：Authorization: Bearer <Key>' : `鉴权头：${form.authHeader.trim() || '<头名>'}: <Key>`;
  }
  // 提示随原机管理列表与目录一起更新，不把一次核对时的入口写死在回执里。
  function pendingTestHint() {
    const { owner, config, read } = form.sent, list = lists.get(owner);
    if (list?.state !== 'ok' || list.seq <= read) return null;
    const entry = list.items.find(item => item.id === config.id);
    if (!entry) return h('p', { class: 'warn small' }, '最近一次读取未找到这条来源，请再点「核对保存结果」。');
    const published = sources().find(source => rowKey(source) === savingKey());
    if (!canTestPending(entry, published)) {
      return h('p', { class: 'warn small' }, '原机读取结果已过期或版本未知，请再点「核对保存结果」。');
    }
    const where = published?.configRevision === entry.configRevision ? '目录卡片' : '总览上方的持有机配置';
    return h('p', { class: 'secondary small' }, `可在${where}中对 ${nameOf(owner)} 上的「${config.id}」点「测试连接」。只按 id 测试持有机当时的配置，无法核实本次保存。`);
  }
  function drawForm() {
    if (!form) { fill(parts.form); return; }
    if (form.note?.probe === 'saved' && !resultFor(form.saved, form.owner)) form.note = null;
    const owner = formOwner(), phase = form.phase, gone = lost(), idle = !form.busy && !frozen() && !gone;
    const keys = formKeys(), keySet = keys?.conflict ? undefined : keys?.current ?? form.keySet;
    const status = keys?.conflict ? '待核对' : keyStatus(keySet);
    keyBox.setAttribute('placeholder', form.rekey ? '上次提交的 Key 已清除，请重新填写' : keys?.conflict ? '请重新读取原持有机核对' : form.editing ? (keySet === false ? '未配置；填写后设置' : `${status}；留空保留原 Key，填新值则替换`) : '可稍后再配置');
    if (frozen()) keyBox.setAttribute('disabled', ''); else keyBox.removeAttribute('disabled');
    formNotice = form.note ? h('p', { class: form.note.kind === 'ok' ? 'ok' : form.note.kind === 'error' ? 'warn' : 'secondary' }, form.note.text) : null;
    fill(parts.form,
      h('h3', {}, form.editing ? `编辑 ${form.id}` : '新建 Source'),
      h('p', { class: 'secondary small' }, `写入目标持有机：${owner ? nameOf(owner) : '（没有可写的节点）'}`),
      gone ? h('p', { class: 'warn' }, lostText()) : null,
      field('标识 id（单机唯一，创建后不可改）', text('id', '标识 id', form.editing ? { readonly: true } : {})),
      field('名称', text('name', '名称')),
      field('协议', pick(form.protocol, Object.entries(PROTOCOL_LABELS), '协议', value => { form.protocol = value; if (!form.editing) form.capabilities = [...PROTOCOLS[value].capabilities]; }), `直连路径后缀：${SUFFIXES[form.protocol]}`),
      field('接口地址 baseUrl', text('baseUrl', '接口地址 baseUrl', { placeholder: 'https://api.example.com/v1' })),
      field('鉴权方式', pick(form.authMode, AUTH_MODES.map(mode => [mode, AUTH_LABELS[mode]]), '鉴权方式', value => { form.authMode = value; }), authNote()),
      form.authMode === 'header' ? field('鉴权头名', text('authHeader', '鉴权头名', { placeholder: 'x-api-key' })) : null,
      form.authMode === 'none' ? null : field(h('span', {}, 'API Key ', form.editing ? tag(status, keySet ? 'on' : 'warn') : null), keyBox, '只写不读：Key 仅存于持有机本地权限受限的文件（目录 0700、文件 0600），不写入跨机同步的记录与策略；保存后这里清空，页面不会再显示'),
      form.editing && (keySet || form.clearKey) ? box(form.clearKey, '清除已配置的 Key', value => { form.clearKey = value; }) : null,
      field('型号列表（逗号或换行分隔，留空由持有机问上游）', area('models', '型号列表', 'gpt-5\ngpt-5-mini')),
      h('div', { class: 'line' }, act('测试当前配置', () => probe('test'), { disabled: !idle }), act('拉取并回填型号', () => probe('models'), { disabled: !idle })),
      !phase && form.editing && keySet && !form.clearKey && form.authMode !== 'none' ? h('p', { class: 'secondary small' }, '连接配置没改且没填新 Key 时，测试与拉取型号用已保存的配置与 Key；改了连接配置请先保存，或填入临时 API Key。') : null,
      h('div', { class: 'line' }, h('span', { class: 'secondary small' }, '能力'), CAPABILITIES.map(name => box(form.capabilities.includes(name), CAP_LABELS[name], checked => {
        form.capabilities = CAPABILITIES.filter(item => (item === name ? checked : form.capabilities.includes(item)));
      }, `能力：${CAP_LABELS[name]}`)), box(form.enabled, '启用', value => { form.enabled = value; }, '启用')),
      PROTOCOLS[form.protocol].standard ? h('div', { class: 'field' }, box(form.spaceService, '作为空间模型服务提供', value => { form.spaceService = value; }), h('span', { class: 'secondary small' }, SPACE_HINT)) : null,
      field('额外请求头 headers（可选，JSON 对象；凭据请用 API Key）', area('headers', '额外请求头 headers', '{"x-team": "demo"}')),
      field('额外请求体 extraBody（可选，JSON 对象，作为请求体顶层默认值）', area('extraBody', '额外请求体 extraBody', '{"temperature": 0.2}')),
      form.conflict ? h('p', { class: 'warn' }, form.conflict) : null,
      formNotice,
      phase === 'unknown' ? pendingTestHint() : null,
      phase === 'unknown' ? h('p', { class: 'warn small' }, '「取消」只放弃这张表单，不会撤回已发出的请求，原请求仍可能生效。') : null,
      phase === 'unknown' || phase === 'checking' ? h('div', { class: 'line' }, act(phase === 'checking' ? '核对中…' : '核对保存结果', verifySave, { disabled: phase === 'checking' })) : null,
      h('div', { class: 'line bar' }, act('取消', cancel, { disabled: Boolean(form.busy) || phase === 'saving' || phase === 'checking' }),
        act(phase === 'saving' ? '保存中…' : form.editing ? '保存' : '新建来源', submit, { disabled: !idle })));
  }

  // ——— 画面 ———
  function deleteProgress({ owner, id, name, revision }, onCard) {
    return h('div', { class: 'confirm' }, h('p', { class: 'small' }, `已请求删除「${name}」（${id} · ${nameOf(owner)}，配置第 ${revision} 版），等待持有机回复。`),
      h('div', { class: 'line bar' }, onCard ? act('取消', null, { disabled: true }) : null,
        act('删除中…', null, { class: 'act danger', disabled: true })));
  }
  function sourceCard(source, onCard) {
    const key = rowKey(source), result = observeKey(resultFor(source), source.keySet), removal = deleting.get(key), asked = removal ? null : confirming.get(key), path = directPath(source), done = id => copied.get(`${key}/${id}`);
    const disabled = !result || result.state === 'loading';
    const keySet = result?.keys.current ?? source.keySet, conflict = result?.keys.conflict && source.authMode !== 'none';
    const ready = keySet === source.keySet ? source.ready : source.enabled && (source.authMode === 'none' || keySet);
    const copyLine = (id, label, value) => h('div', { class: 'copy' }, h('span', { class: 'secondary small' }, label), h('code', {}, value),
      act(`复制${label}`, () => copy(value, `${key}/${id}`)), done(id) ? h('span', { class: done(id).ok ? 'ok small' : 'warn small' }, done(id).text) : null);
    return h('div', { class: source.enabled ? 'card source' : 'card source off' },
      h('div', { class: 'line' }, h('span', { class: 'who truncate' }, source.name, tag(PROTOCOL_LABELS[source.protocol] ?? source.protocol)),
        h('span', { class: 'tags' }, source.offline ? tag('持有机离线', 'warn') : tag('在线', 'on'), tag(source.enabled ? '已启用' : '已停用', source.enabled ? 'on' : 'warn'),
          conflict ? tag('Key 状态待核对', 'warn') : [tag(ready ? '就绪' : '未就绪', ready ? 'on' : 'warn'),
            source.authMode === 'none' ? tag('免鉴权') : keySet ? tag('已配 Key', 'on') : tag('未配 Key', 'warn')], spaceTag(source))),
      h('p', { class: 'secondary small num' }, `${source.id} · ${source.baseUrlHost} · ${source.models.length} 个型号 · 配置第 ${source.configRevision} 版`),
      result && !result.hideLastError && keySet === source.keySet && source.lastError ? h('p', { class: 'warn small' }, `最近一次探测失败：${source.lastError}`) : null,
      h('div', { class: 'line' }, act('编辑', () => edit(source), { disabled: locked() || Boolean(removal) }), act(result?.kind === 'test' && result.state === 'loading' ? '测试中…' : '测试连接', checkAction(result, 'test'), { disabled }),
        act(result?.kind === 'models' && result.state === 'loading' ? '拉取中…' : '拉取型号', checkAction(result, 'models'), { disabled }),
        confirming.has(key) || removal ? null : act('删除', () => { if (confirming.has(key)) return; confirming.set(key, { owner: source.owner, id: source.id, name: source.name, configRevision: source.configRevision }); drawOverview(); }, { disabled: savingKey() === key })),
      !result ? h('p', { class: 'warn small' }, checkHint) : null,
      onCard ? deleteProgress(removal.source, true)
        : removal && removal.state !== 'busy' ? h('p', { class: 'warn small' }, '删除待核对，见上方「待核对的删除」')
        : asked ? h('div', { class: 'confirm' }, h('p', { class: 'small' }, `删除「${asked.name}」（配置第 ${asked.configRevision} 版）？持有机上的配置与 API Key 一并删除，不能恢复；这期间它被改过或重建就不会删。`),
          h('p', { class: 'small' }, SHARE_HINT),
          h('div', { class: 'line bar' }, act('取消', () => { if (deleting.has(key) || confirming.get(key) !== asked) return; confirming.delete(key); drawOverview(); }),
            act('删除这条来源', () => { if (confirming.get(key) === asked) remove(asked); }, { class: 'act danger' }))) : null,
      result?.state === 'ok' ? h('p', { class: result.ok ? 'ok small' : 'warn small' }, result.text) : null,
      h('details', { class: 'direct', open: expanded.has(source.recordId), ontoggle: event => { if (event.target.open) expanded.add(source.recordId); else expanded.delete(source.recordId); } }, h('summary', {}, '评测直连信息'),
        copyLine('record', '记录 ID', source.recordId), copyLine('path', '直连路径', path),
        h('p', { class: 'secondary small' }, '固定直连这条来源，单次执行、不回退。加 ?requestId=… 指定回执编号；?mode=route 是别的机器日常路由的复用，不写回执。')));
  }
  // 待核对的删除的动作：配置仍在时可再核对，或「再次删除…」后看着当前目标（持有机、名称、id）显式确认再删，左「取消」、右「删除这条来源」。
  let overviewVersion = 0;
  function unsettledActions(key, item, source, allowKeep) {
    const version = overviewVersion;
    const where = nameOf(item.source.owner), live = () => version === overviewVersion, asked = item.asked;
    if (item.state === 'confirm') return [h('p', { class: 'small' }, `再删一次 ${where} 上的「${asked.name}」（${asked.id}，配置第 ${asked.revision} 版）？只发给这台持有机的这一版，配置与 API Key 一并删除，不能恢复。`), h('p', { class: 'small' }, SHARE_HINT),
      h('div', { class: 'line bar' }, act('取消', () => { if (live() && item.asked === asked) { Object.assign(item, { state: 'remains', asked: null }); drawOverview(); } }),
        act('删除这条来源', () => live() && again(key, item, asked), { class: 'act danger' }))];
    return h('div', { class: 'line' }, act(item.state === 'checking' ? '核对中…' : '核对删除结果', () => live() && verifyDelete(key), { disabled: item.state === 'checking' }),
      item.state === 'remains' && source ? act('再次删除…', () => { if (live() && item.state === 'remains') { Object.assign(item, { state: 'confirm', asked: { ...source } }); drawOverview(); } }) : null,
      item.state === 'remains' && allowKeep ? act('保留此来源', () => live() && keep(key, item)) : null);
  }
  function unsettledRow([key, item]) {
    if (item.state === 'busy') return deleteProgress(item.source, false);
    const { owner, id } = item.source;
    const { source, text, allowKeep } = deleteOptions(item);
    return h('div', { class: 'confirm' }, h('p', { class: 'small' }, `${source?.name ?? item.source.name}（${id} · ${nameOf(owner)}）`),
      text && h('p', { class: 'warn small' }, text), unsettledActions(key, item, source, allowKeep));
  }
  function drawOverview() {
    overviewVersion++;   // 旧面板的回调不能替新一轮核对保留或确认删除
    const all = sources(), shelf = unlisted(), places = [...new Set([...all].sort((a, b) => Number(b.local) - Number(a.local) || a.location.localeCompare(b.location)).map(source => source.owner))];
    // 只有首次删除且原版卡仍在，进度才留在卡上。再删或目录撤卡、换版时只在待核对区显示。
    const inline = new Map();
    for (const source of all) {
      const key = rowKey(source), item = deleting.get(key);
      if (item?.state === 'busy' && !item.again && item.source.revision === source.configRevision) inline.set(key, source);
    }
    const unsettled = [...deleting].filter(([key]) => !inline.has(key));
    fill(parts.overview,
      h('h2', {}, '全空间来源', h('span', { class: 'secondary' }, `${all.length} 条`), act('刷新', () => refresh())),
      note ? h('p', { class: note.kind === 'ok' ? 'ok' : 'warn' }, note.text) : null,
      shelf.length ? h('div', { class: 'card kept' }, h('h3', {}, '持有机上已有、目录里还没列出的来源'),
        h('p', { class: 'secondary small' }, '目录尚未列出这些配置，可能仍显示旧版。测试与编辑都只发给原持有机。'),
        shelf.flatMap(item => {
          const result = resultFor(item), testing = result?.state === 'loading';
          return [h('div', { class: 'line' }, h('span', { class: 'small' }, `${item.name}（${item.id} · ${nameOf(item.owner)}）`),
            rowKey(item) === savingKey() && result ? tag(`原机读到第 ${item.configRevision} 版`) : null, item.stale ? tag('上次读取的结果，最近一次读取失败', 'warn') : null,
            act(testing ? '测试中…' : '测试连接', checkAction(result, 'test'), { disabled: !result || testing }),
            act('编辑这条来源', () => edit(item), { disabled: locked() || deleting.has(rowKey(item)) })),
          !result ? h('p', { class: 'warn small' }, checkHint) : null,
          result?.state === 'ok' ? h('p', { class: result.ok ? 'ok small' : 'warn small' }, result.text) : null];
        })) : null,
      unsettled.length ? h('div', { class: 'card unsettled' }, h('h3', {}, '待核对的删除'), unsettled.map(unsettledRow)) : null,
      all.length ? places.map(owner => {
        const group = all.filter(source => source.owner === owner).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
        return h('div', { class: 'place' }, h('h3', {}, group[0].location, group[0].local ? tag('本机') : null, group[0].offline ? tag('离线', 'warn') : null), group.map(source => sourceCard(source, inline.get(rowKey(source)) === source)));
      }) : empty(shelf.length ? '空间目录里还没有已发布的来源。' : '空间里还没有来源：在下面选一台目标持有机，点「新建 Source」添加第一条上游连接。'));
  }
  function drawManage() {
    const owner = chosen(), list = lists.get(owner), gone = Boolean(owner) && !present(owner), options = listed(), missing = unlisted().filter(item => item.owner === owner).length;
    const count = list?.items ? `${nameOf(owner)} 上有 ${list.items.length} 条来源配置${missing ? `，其中 ${missing} 条目录里还没列出（见上方「持有机上已有、目录里还没列出的来源」）` : ''}` : '';
    const previous = count ? ` 按已知配置统计，${count}` : '';
    drawnNodes = nodesKey();
    for (const node of options) seen.set(node.owner, node.name);
    fill(parts.manage,
      h('h2', {}, '管理来源', owner && !gone ? act('重新读取', () => loadList(owner), { disabled: list?.state === 'loading' }) : null),
      h('div', { class: 'card' },
        h('div', { class: 'line' }, h('span', { class: 'secondary' }, '目标持有机'),
          h('select', { 'aria-label': '目标持有机', disabled: locked(), onchange: event => {
            if (locked() || !present(event.target.value)) { drawManage(); return; }   // 选的机器已不在（含没重画的旧下拉）：不改绑、不动输入、不发请求
            target = event.target.value; epoch++;
            if (form && !form.editing && form.owner !== target) { form.owner = target; form.note = null; wipe(); }   // 明确改选才换新建表单的目标，为上一台填的 Key 不带过去
            loadList(target); drawForm();
          } },
            options.map(node => h('option', { value: node.owner, selected: !gone && node.owner === owner }, `${node.name}${node.local ? '（本机）' : ''}`)),
            gone ? h('option', { value: owner, selected: true }, `${nameOf(owner)}（已不可用）`) : null)),
        h('p', { class: 'secondary small' }, gone ? `${nameOf(owner)} 已不在机器列表里。` : !owner ? '没有可用的节点。' : !list ? '还没有读取这台机器上的配置。'
          : list.state === 'loading' ? `读取中…${previous}` : list.state === 'error' ? `读不到 ${nameOf(owner)} 的配置：${list.error}${previous}` : count),
        h('div', { class: 'line' }, act('新建 Source', () => {
          if (locked() || owner !== target || !present(owner)) { drawManage(); return; }   // 只按画出时显示、且仍是当前选择又还在的那台新建（含没重画的旧按钮）
          form = { ...blankForm(), owner }; epoch++; note = null; wipe(); draw();
        }, { disabled: !owner || gone || locked() })),
        parts.form));
    drawForm();
  }
  function draw() { drawOverview(); drawManage(); if (active && present(chosen()) && !lists.has(target)) loadList(target); }
  // sync()：目录记录变了时调用，只在机器列表（增删、改名）变了时重画管理区，平时不打断正在输入的表单。
  return { node: root, draw, sync: () => { if (nodesKey() !== drawnNodes) drawManage(); }, activate: on => { active = on; if (on) draw(); } };
}
