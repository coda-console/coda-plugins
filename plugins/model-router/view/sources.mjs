// 「来源」页签：空间里全部机器的 Sources（上游连接）总览，以及对目标持有机的新建、编辑、测试、拉型号、删除。
// 总览读锚点 status 里的非密摘要；管理动作经 `fetch('coda-view://service/source-admin/…?coda-machine=<持有机>')` 直达持有机的管理服务（页面不经 coda.call 传任何配置）。
// API Key 只存在密码框与这个模块的一个局部变量里：不回显、不进查询串与视图状态，保存成功后清空；留空保存发 keep，新值发 set，「清除 Key」发 clear。
// 外来文字（名称、地址、型号、错误）只经 textContent / 文本节点渲染。
import { AUTH_MODES, CAPABILITIES, PROTOCOLS } from '../lib/protocols.mjs';
import { act, empty, fill, h, message, tag } from './dom.mjs';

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
const PREVIEW = 20;
const MAX_MODELS = 200;
const adminUrl = (owner, path) => `coda-view://service/source-admin${path}?coda-machine=${encodeURIComponent(owner)}`;

async function admin(owner, path, body) {
  const response = await fetch(adminUrl(owner, path), body === undefined ? { method: 'GET' } : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error?.message ?? `HTTP ${response.status}`);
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
  capabilities: [...PROTOCOLS['openai-completions'].capabilities], headers: '', extraBody: '', enabled: true, keySet: false, clearKey: false, busy: false, note: null,
});
const formOf = (owner, entry) => ({
  ...blankForm(), editing: true, owner, id: entry.id, name: entry.name, protocol: entry.protocol, baseUrl: entry.baseUrl, authMode: entry.authMode, authHeader: entry.authHeader ?? '',
  models: entry.models.join('\n'), capabilities: [...entry.capabilities], enabled: entry.enabled, keySet: entry.keySet, saved: entry, revision: entry.configRevision,
  headers: Object.keys(entry.headers ?? {}).length ? JSON.stringify(entry.headers, null, 2) : '', extraBody: Object.keys(entry.extraBody ?? {}).length ? JSON.stringify(entry.extraBody, null, 2) : '',
});
// 决定「测试 / 拉型号」连的是哪里的字段：协议、地址、鉴权与普通请求头（规整后比较）。
const connectionOf = config => JSON.stringify([config.protocol, config.baseUrl.trim().replace(/\/+$/, ''), config.authMode, config.authMode === 'header' ? (config.authHeader ?? '').trim().toLowerCase() : '',
  Object.entries(config.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]).sort()]);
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
  const lists = new Map(), results = new Map(), confirming = new Set(), copied = new Map(), expanded = new Set();   // 持有机 → 它的管理列表；Source → 最近一次测试或拉型号；等二次确认的删除；复制结果；展开着的直连信息（记录 ID，重画后保持展开）
  let target = null, form = null, note = null, active = false, secret = '', epoch = 0;   // epoch：表单实例序号，打开新建、编辑、关闭或切换目标持有机时加一；迟到的异步结果只在序号没变时才写回表单
  // 密码框建一次反复用：重画表单不丢输入，也不把 Key 放进任何属性。
  const keyBox = h('input', { type: 'password', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'API Key', oninput: event => { secret = event.target.value; } });
  const wipe = () => { secret = ''; keyBox.value = ''; };

  const chosen = () => { const list = nodes(); return (list.find(node => node.owner === target) ?? list.find(node => node.local) ?? list[0])?.owner ?? null; };
  const nameOf = owner => nodes().find(node => node.owner === owner)?.name ?? owner;
  const rowKey = source => `${source.owner}/${source.id}`;
  const keyUsed = () => form.authMode !== 'none' && secret !== '';

  async function loadList(owner) {
    lists.set(owner, { state: 'loading' }); drawManage();
    try { lists.set(owner, { state: 'ok', items: (await admin(owner, '/sources')).sources }); } catch (error) { lists.set(owner, { state: 'error', error: message(error) }); }
    drawManage();
  }
  const reread = owner => Promise.all([loadList(owner), refresh()]);

  async function copy(text, key) {
    try { await globalThis.navigator.clipboard.writeText(text); copied.set(key, { ok: true, text: '已复制' }); } catch { copied.set(key, { ok: false, text: '这里不能自动复制，请选中上面的文字手动复制' }); }
    drawOverview();
  }

  // ——— 已保存 Source 的快捷动作（发往它的持有机） ———
  async function check(source, kind) {
    const key = rowKey(source);
    results.set(key, { kind, state: 'loading' }); drawOverview();
    try {
      const data = await admin(source.owner, kind === 'test' ? '/sources/test' : '/sources/models', { id: source.id });
      results.set(key, { kind, state: 'ok', text: kind === 'test' ? describeTest(data) : modelsText(data.ids), ok: kind === 'test' ? data.ok : true });
    } catch (error) { results.set(key, { kind, state: 'ok', ok: false, text: `${kind === 'test' ? '测试' : '拉取型号'}失败：${message(error)}` }); }
    drawOverview();
  }
  async function remove(source) {
    confirming.delete(rowKey(source));
    try {
      await admin(source.owner, '/sources/delete', { id: source.id });
      if (form?.editing && form.owner === source.owner && form.id === source.id) { form = null; epoch++; wipe(); }   // 只有删的正是正在编辑的那条才收表单、清密码框
      results.delete(rowKey(source));
      note = { kind: 'ok', text: `已删除「${source.name}」（${nameOf(source.owner)}）` };
    } catch (error) { note = { kind: 'error', text: `删除失败：${message(error)}` }; }
    draw();
    await reread(source.owner);
  }
  async function edit(source) {
    const mine = ++epoch;
    await loadList(source.owner);
    if (mine !== epoch) return;
    const list = lists.get(source.owner), entry = list.items?.find(item => item.id === source.id);
    if (!entry) { note = { kind: 'error', text: list.error ? `读不到 ${nameOf(source.owner)} 上的配置：${list.error}` : `${nameOf(source.owner)} 上没有读到「${source.name}」的配置` }; draw(); return; }
    target = source.owner; form = formOf(source.owner, entry); note = null; wipe();
    draw();
  }

  // ——— 表单 ———
  const formOwner = () => form.owner ?? chosen();
  function configOf() {
    const models = form.models.split(/[\n,，]/).map(item => item.trim()).filter(Boolean);
    return {
      id: form.id.trim(), name: form.name, protocol: form.protocol, baseUrl: form.baseUrl, authMode: form.authMode, ...(form.authMode === 'header' ? { authHeader: form.authHeader.trim() } : {}),
      models, headers: jsonObject(form.headers, 'headers'), extraBody: jsonObject(form.extraBody, 'extraBody'), capabilities: form.capabilities, enabled: form.enabled,
    };
  }
  function keyFields() {
    if (form.clearKey && keyUsed()) throw new Error('不能同时清除 Key 和设置新 Key');
    if (form.clearKey) return { apiKeyAction: 'clear' };
    return keyUsed() ? { apiKeyAction: 'set', apiKey: secret } : { apiKeyAction: 'keep' };
  }
  const refuse = text => { form.note = { kind: 'error', text }; drawForm(); };

  // 表单的异步结果（保存、测试、拉型号）按发起时的 epoch 对账：表单已被换掉、关掉或换了目标持有机，就不再改写当前这张表单，也不清它的密码框。
  async function submit() {
    if (form.busy) return;
    let body;
    try { body = { ...configOf(), ...keyFields(), ...(form.editing ? { expectedRevision: form.revision } : { createOnly: true }) }; } catch (error) { refuse(message(error)); return; }
    const own = form, mine = epoch, owner = formOwner(), editing = form.editing;
    own.busy = true; own.note = null; drawForm();
    try {
      const saved = await admin(owner, '/sources', body);
      note = { kind: 'ok', text: `已${editing ? '保存' : '新建'}「${saved.name}」到 ${nameOf(owner)}（配置第 ${saved.configRevision} 版）` };
      if (mine === epoch) { form = null; wipe(); } else own.busy = false;
      draw();
      await reread(owner);
    } catch (error) {
      own.busy = false;
      if (mine === epoch) own.note = { kind: 'error', text: `保存失败：${message(error)}` }; else note = { kind: 'error', text: `保存失败：${message(error)}` };
      draw();
    }
  }
  // 当前表单草稿的临时测试或拉型号。草稿要鉴权、没填临时 Key、又是已配 Key 的已保存来源时：连接配置没改就让持有机用已保存的配置与 Key（{ id }）；改过就拒绝，绝不退回测旧配置。其余情况带这份草稿发临时探测（填了 Key 才带，只在这一次请求里用）。
  async function probe(kind) {
    let request;
    try {
      const config = configOf();
      if (form.editing && form.keySet && !form.clearKey && !keyUsed() && form.authMode !== 'none') {
        if (connectionOf(config) !== connectionOf(form.saved)) { refuse('修改连接配置后测试请先保存，或填入临时 API Key'); return; }
        request = { id: form.id };
      } else request = { source: config, ...(keyUsed() ? { apiKey: secret } : {}) };
    } catch (error) { refuse(message(error)); return; }
    const own = form, mine = epoch, owner = formOwner(), what = kind === 'test' ? '测试' : '拉取型号';
    own.busy = true; own.note = { kind: 'info', text: kind === 'test' ? '测试中…' : '拉取中…' }; drawForm();
    let result;
    try {
      const data = await admin(owner, kind === 'test' ? '/sources/test' : '/sources/models', request);
      result = kind === 'test' ? { kind: data.ok ? 'ok' : 'error', text: describeTest(data) }
        : { kind: 'ok', text: `已回填 ${Math.min(data.ids.length, MAX_MODELS)} 个型号${data.ids.length > MAX_MODELS ? `（上游共 ${data.ids.length} 个，配置至多 ${MAX_MODELS} 个）` : ''}`, models: data.ids.slice(0, MAX_MODELS).join('\n') };
    } catch (error) { result = { kind: 'error', text: `${what}失败：${message(error)}` }; }
    own.busy = false;
    if (mine === epoch) { own.note = { kind: result.kind, text: result.text }; if (result.models !== undefined) own.models = result.models; }
    if (form === own) drawForm();
  }

  const field = (label, control, hint) => h('label', { class: 'field' }, h('span', { class: 'secondary small' }, label), control, hint ? h('span', { class: 'secondary small' }, hint) : null);
  const text = (key, label, extra = {}) => h('input', { type: 'text', value: form[key], 'aria-label': label, autocomplete: 'off', oninput: event => { form[key] = event.target.value; }, ...extra });
  const area = (key, label, placeholder) => h('textarea', { rows: 3, placeholder, spellcheck: 'false', 'aria-label': label, oninput: event => { form[key] = event.target.value; } }, form[key]);
  const pick = (value, options, label, onchange) => h('select', { 'aria-label': label, onchange: event => { onchange(event.target.value); drawForm(); } }, options.map(([key, name]) => h('option', { value: key, selected: key === value }, name)));
  const box = (checked, name, onchange, label) => h('label', { class: 'check' }, h('input', { type: 'checkbox', checked, 'aria-label': label ?? name, onchange: event => { onchange(event.target.checked); drawForm(); } }), name);

  function authNote() {
    if (form.authMode === 'none') return '免鉴权：不带任何凭据，适合本地服务。';
    if (form.authMode === 'default') return `协议默认鉴权：${defaultAuth(form.protocol)}`;
    return form.authMode === 'bearer' ? '鉴权头：Authorization: Bearer <Key>' : `鉴权头：${form.authHeader.trim() || '<头名>'}: <Key>`;
  }
  function drawForm() {
    if (!form) { fill(parts.form); return; }
    const owner = formOwner();
    keyBox.setAttribute('placeholder', form.editing ? (form.keySet ? '已配置；留空保留原 Key，填新值则替换' : '未配置；填写后设置') : '可稍后再配置');
    fill(parts.form,
      h('h3', {}, form.editing ? `编辑 ${form.id}` : '新建 Source'),
      h('p', { class: 'secondary small' }, `写入目标持有机：${owner ? nameOf(owner) : '（没有可写的节点）'}`),
      field('标识 id（单机唯一，创建后不可改）', text('id', '标识 id', form.editing ? { readonly: true } : {})),
      field('名称', text('name', '名称')),
      field('协议', pick(form.protocol, Object.entries(PROTOCOL_LABELS), '协议', value => { form.protocol = value; if (!form.editing) form.capabilities = [...PROTOCOLS[value].capabilities]; }), `直连路径后缀：${SUFFIXES[form.protocol]}`),
      field('接口地址 baseUrl', text('baseUrl', '接口地址 baseUrl', { placeholder: 'https://api.example.com/v1' })),
      field('鉴权方式', pick(form.authMode, AUTH_MODES.map(mode => [mode, AUTH_LABELS[mode]]), '鉴权方式', value => { form.authMode = value; }), authNote()),
      form.authMode === 'header' ? field('鉴权头名', text('authHeader', '鉴权头名', { placeholder: 'x-api-key' })) : null,
      form.authMode === 'none' ? null : field(h('span', {}, 'API Key ', form.editing ? tag(form.keySet ? '已配置' : '未配置', form.keySet ? 'on' : 'warn') : null), keyBox, '只写不读：Key 仅存于持有机本地权限受限的文件（目录 0700、文件 0600），不写入跨机同步的记录与策略；保存后这里清空，页面不会再显示'),
      form.editing && form.keySet ? box(form.clearKey, '清除已配置的 Key', value => { form.clearKey = value; }) : null,
      field('型号列表（逗号或换行分隔，留空由持有机问上游）', area('models', '型号列表', 'gpt-5\ngpt-5-mini')),
      h('div', { class: 'line' }, h('span', { class: 'secondary small' }, '能力'), CAPABILITIES.map(name => box(form.capabilities.includes(name), CAP_LABELS[name], checked => {
        form.capabilities = CAPABILITIES.filter(item => (item === name ? checked : form.capabilities.includes(item)));
      }, `能力：${CAP_LABELS[name]}`)), box(form.enabled, '启用', value => { form.enabled = value; }, '启用')),
      field('额外请求头 headers（可选，JSON 对象；凭据请用 API Key）', area('headers', '额外请求头 headers', '{"x-team": "demo"}')),
      field('额外请求体 extraBody（可选，JSON 对象，作为请求体顶层默认值）', area('extraBody', '额外请求体 extraBody', '{"temperature": 0.2}')),
      form.note ? h('p', { class: form.note.kind === 'ok' ? 'ok' : form.note.kind === 'error' ? 'warn' : 'secondary' }, form.note.text) : null,
      form.editing && form.keySet && !form.clearKey && form.authMode !== 'none' ? h('p', { class: 'secondary small' }, '连接配置没改且没填新 Key 时，测试与拉取型号用已保存的配置与 Key；改了连接配置请先保存，或填入临时 API Key。') : null,
      h('div', { class: 'line' }, act(form.busy ? '处理中…' : '保存', submit, { disabled: form.busy }), act('测试当前配置', () => probe('test'), { disabled: form.busy }),
        act('拉取并回填型号', () => probe('models'), { disabled: form.busy }), act('取消', () => { form = null; epoch++; wipe(); draw(); }, { disabled: form.busy })));
  }

  // ——— 画面 ———
  function sourceCard(source) {
    const key = rowKey(source), result = results.get(key), path = directPath(source), done = id => copied.get(`${key}/${id}`);
    const copyLine = (id, label, value) => h('div', { class: 'copy' }, h('span', { class: 'secondary small' }, label), h('code', {}, value),
      act(`复制${label}`, () => copy(value, `${key}/${id}`)), done(id) ? h('span', { class: done(id).ok ? 'ok small' : 'warn small' }, done(id).text) : null);
    return h('div', { class: source.enabled ? 'card source' : 'card source off' },
      h('div', { class: 'line' }, h('span', { class: 'who truncate' }, source.name, tag(PROTOCOL_LABELS[source.protocol] ?? source.protocol)),
        h('span', { class: 'tags' }, source.offline ? tag('持有机离线', 'warn') : tag('在线', 'on'), tag(source.enabled ? '已启用' : '已停用', source.enabled ? 'on' : 'warn'), tag(source.ready ? '就绪' : '未就绪', source.ready ? 'on' : 'warn'),
          source.authMode === 'none' ? tag('免鉴权') : source.keySet ? tag('已配 Key', 'on') : tag('未配 Key', 'warn'))),
      h('p', { class: 'secondary small num' }, `${source.id} · ${source.baseUrlHost} · ${source.models.length} 个型号 · 配置第 ${source.configRevision} 版`),
      source.lastError ? h('p', { class: 'warn small' }, `最近一次探测失败：${source.lastError}`) : null,
      h('div', { class: 'line' }, act('编辑', () => edit(source)), act(result?.kind === 'test' && result.state === 'loading' ? '测试中…' : '测试连接', () => check(source, 'test'), { disabled: result?.state === 'loading' }),
        act(result?.kind === 'models' && result.state === 'loading' ? '拉取中…' : '拉取型号', () => check(source, 'models'), { disabled: result?.state === 'loading' }),
        confirming.has(key)
          ? [act('确认删除', () => remove(source), { class: 'act danger' }), act('取消删除', () => { confirming.delete(key); drawOverview(); })]
          : act('删除', () => { confirming.add(key); drawOverview(); })),
      result?.state === 'ok' ? h('p', { class: result.ok ? 'ok small' : 'warn small' }, result.text) : null,
      h('details', { class: 'direct', open: expanded.has(source.recordId), ontoggle: event => { if (event.target.open) expanded.add(source.recordId); else expanded.delete(source.recordId); } }, h('summary', {}, '评测直连信息'),
        copyLine('record', '记录 ID', source.recordId), copyLine('path', '直连路径', path),
        h('p', { class: 'secondary small' }, '固定直连这条来源，单次执行、不回退。加 ?requestId=… 指定回执编号；?mode=route 是别的机器日常路由的复用，不写回执。')));
  }
  function drawOverview() {
    const all = sources(), places = [...new Set([...all].sort((a, b) => Number(b.local) - Number(a.local) || a.location.localeCompare(b.location)).map(source => source.owner))];
    fill(parts.overview,
      h('h2', {}, '全空间来源', h('span', { class: 'secondary' }, `${all.length} 条`), act('刷新', () => refresh())),
      note ? h('p', { class: note.kind === 'ok' ? 'ok' : 'warn' }, note.text) : null,
      all.length ? places.map(owner => {
        const group = all.filter(source => source.owner === owner).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
        return h('div', { class: 'place' }, h('h3', {}, group[0].location, group[0].local ? tag('本机') : null, group[0].offline ? tag('离线', 'warn') : null), group.map(sourceCard));
      }) : empty('空间里还没有来源：在下面选一台目标持有机，点「新建 Source」添加第一条上游连接。'));
  }
  function drawManage() {
    const owner = chosen(), list = lists.get(owner), options = [...nodes()].sort((a, b) => Number(b.local) - Number(a.local) || a.name.localeCompare(b.name));
    fill(parts.manage,
      h('h2', {}, '管理来源', owner ? act('重新读取', () => loadList(owner), { disabled: list?.state === 'loading' }) : null),
      h('div', { class: 'card' },
        h('div', { class: 'line' }, h('span', { class: 'secondary' }, '目标持有机'),
          h('select', { 'aria-label': '目标持有机', onchange: event => { target = event.target.value; epoch++; loadList(target); drawForm(); } }, options.map(node => h('option', { value: node.owner, selected: node.owner === owner }, `${node.name}${node.local ? '（本机）' : ''}`)))),
        h('p', { class: 'secondary small' }, !owner ? '没有可用的节点。' : !list ? '还没有读取这台机器上的配置。'
          : list.state === 'loading' ? '读取中…' : list.state === 'error' ? `读不到 ${nameOf(owner)} 的配置：${list.error}` : `${nameOf(owner)} 上有 ${list.items.length} 条来源配置`),
        h('div', { class: 'line' }, act('新建 Source', () => { form = blankForm(); epoch++; note = null; wipe(); drawForm(); drawOverview(); }, { disabled: !owner })),
        parts.form));
    drawForm();
  }
  function draw() { drawOverview(); drawManage(); if (active && chosen() && !lists.has(chosen())) loadList(chosen()); }
  return { node: root, draw, activate: on => { active = on; if (on) draw(); } };
}
