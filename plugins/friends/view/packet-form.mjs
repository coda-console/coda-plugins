// 发红包：统一填单的红包分享码模式，分「发新红包」「已发记录」两个独立分栏。
// 发新红包：先选 Agent（本机原生，或转发借入的，注明借自谁；不能转的写明原因、不可选），再定份数（常用预设 + 自定义），再调总额（输入框与滑杆）；
// 金额旁实时给出「每份 × 份数 = 实际总额」，每份按最接近的整美分对齐（与模块同一套 alignPacketBudget），实际总额与输入不同时据实说上调还是下调；
// 有效期预设 1 / 3 / 7 / 14 / 30 天或自定义 1–365 天。底部固定的确认区复述实际签发总额与预计到期。
// 签发走统一写管线（requestId 与 packetId 一起锁定）：签发中、结果待确认时全部输入冻结；没动过表单的重试沿用同一个 packetId，任一项一改就换新号。
// 签发成功进入结果交付区：正式到期、每份 / 份数 / 实际总额、二维码（「红包分享二维码」）、分享码、复制与原地的复制结果。
// 已发记录：列出发过的红包，可再拿出分享码与二维码、收回、人工核销待核算的轮次。
import { MICRO_USD, alignPacketBudget } from '../lib/packet-budget.mjs';
import { fill, h, keepFocus, qrSvg } from './dom.mjs';
import { fillConfirm } from './form-shell.mjs';
import { createPicker, uuidV4, writeNote } from './share-form.mjs';

const DAY_MS = 86_400_000;
const PACKET_DAYS = [1, 3, 7, 14, 30];
const SHARE_PRESETS = [1, 2, 3, 5, 10];
export const usd = microUsd => `$${(microUsd / MICRO_USD).toFixed(2)}`;
export const daysLeft = expiresAt => (expiresAt <= Date.now() ? '已过期' : `剩 ${Math.ceil((expiresAt - Date.now()) / DAY_MS)} 天`);
const PACKET_STATUS = { active: ['可领', 'bound'], exhausted: ['已领完', 'pending'], expired: ['已过期', 'pending'], revoking: ['收回未完成', 'conflict'], revoked: ['已收回', 'conflict'] };
const centsUsd = cents => (cents / 100).toFixed(2);
const CENT = 10_000;

// 按输入的十进制原文换算成整数美分（不经浮点）：两位小数以后只许是 0，否则给 null。
function centsOf(text) {
  const m = /^(\d*)(?:\.(\d*))?$/.exec(text.trim());
  if (!m || !(m[1] || m[2]) || /[1-9]/.test(m[2]?.slice(2) ?? '')) return null;
  return Number(m[1] || 0) * 100 + Number((m[2] ?? '').slice(0, 2).padEnd(2, '0'));
}

/** 实际总额与输入总额不同时的说明：上调还是下调、差多少。 */
function alignNote(draft) {
  if (!draft.adjusted) return null;
  const up = draft.actualTotalMicroUsd > draft.totalMicroUsd, diff = Math.abs(draft.actualTotalMicroUsd - draft.totalMicroUsd);
  return `每份按最接近的整美分对齐，实际总额比输入的 ${usd(draft.totalMicroUsd)} ${up ? '上调' : '下调'}了 ${usd(diff)}`;
}

/**
 * `env`：`ask`、`writes`、`dialogs`、`coda`、`multi`、`formatTime`、`shareRow(...)`（统一的行）、`draw()`（整页重画，行尾菜单经它开合）。
 */
export function createPacketForm(env) {
  const { ask, writes, dialogs, formatTime } = env;
  // 发出、收回、核销在途（含结果不明的签发正在后台重试、查回）：标题栏关闭、遮罩、Escape、底栏取消与别的弹层顶替都不收这一层。
  // 结果交付与已发记录是查看页，标题栏的退出称「关闭」。
  const busy = () => Boolean(pk && (pk.busy || pk.entry?.busy || pk.revoking.size || pk.writingOff.size));
  const dialog = dialogs.make({ title: '发红包', close: '关闭', foot: true, busy, onClose: () => { pk = null; } });
  let pk = null;
  // 每台签发机（按成员 ID）一份，只在这一页的内存里、不跨机、不写存储：列表读代次、在途的读、收回与核销的提示，以及结果不明、等核对的红包
  // （checks：红包号 → { need：要等的读代次, kind, round, message, packet：不带分享码的展示信息 }）。关掉弹层再打开同一台，照旧锁着、照旧能核对。
  // 回执已证明、还没被随后发出的读确认的：facts（红包号 → { status：收回成功是 revoked、只做了一部分是 revoking, need }）与
  // offs（核销成功的轮次：{ round：轮次键, need }），盖在旧列表上；更早发出的读晚到、读失败都不揭掉。
  const holders = new Map();
  const holderOf = m => {
    if (!holders.has(m.id)) holders.set(m.id, { gen: 0, shown: 0, reading: new Set(), checks: new Map(), facts: new Map(), offs: [], revokeErrors: new Map(), writeOffErrors: new Map() });
    return holders.get(m.id);
  };
  const sameRound = (a, b) => a.grantId === b.grantId && a.providerId === b.providerId && a.executionId === b.executionId;
  // 跨弹层只留认出这一轮的键，不留整条轮次。
  const roundKey = ({ grantId, providerId, executionId }) => ({ grantId, providerId, executionId });
  const roundLabel = round => `授权 ${round.grantId.slice(0, 8)} · 轮次 ${round.executionId.slice(0, 8)}`;
  // 核销提示按红包、轮次各留一条（writeOffErrors：红包号 → [{ round：轮次键, text, need }]）：设、清只动这一轮，别的轮次的照旧。
  // text 为空就是拿掉这一轮的；need 是能凭「已不待核算」拿掉它的最早读代次。
  function markOff(holder, id, round, text, need) {
    const rest = (holder.writeOffErrors.get(id) ?? []).filter(one => !sameRound(one.round, round));
    holder.writeOffErrors.set(id, text ? [...rest, { round, text, need }] : rest);
  }

  // 发出、收回、核销在途：不换成别台、不重置此刻的草稿与请求，准入了才建新的表单状态。
  function open(m, trigger) {
    if (!dialogs.canShow(dialog)) return;
    const form = {
      tabs: h('div', { class: 'segs', role: 'tablist', 'aria-label': '发红包' }),
      newPane: h('section', { class: 'pane', role: 'tabpanel' }), sentPane: h('section', { class: 'pane', role: 'tabpanel' }),
      shares: h('div', { class: 'segs', role: 'radiogroup', 'aria-label': '份数' }),
      customShares: h('input', { type: 'number', min: '1', step: '1', inputmode: 'numeric', 'aria-label': '自定义份数', placeholder: '自定义份数',
        oninput: e => { edit(); pk.shares = e.target.value === '' ? null : Number(e.target.value); pk.customShares = e.target.value !== ''; drawShares(); syncSlider(); update(); } }),
      slider: h('input', { type: 'range', min: '0.01', step: '0.01', 'aria-label': '总额滑杆', oninput: () => {
        if (pk.form.slider.disabled) return;
        edit(); pk.edited = true;
        pk.form.slider.value = pk.form.total.value = onGrid(pk.form.slider.value);
        update();
      } }),
      total: h('input', { type: 'number', min: '0.01', step: '0.01', inputmode: 'decimal', 'aria-label': '总额（美元）', oninput: e => { edit(); pk.edited = true; pk.form.slider.value = e.target.value; update(); } }),
      calc: h('p', { class: 'calc', role: 'status', 'aria-live': 'polite' }), align: h('p', { class: 'hint' }),
      days: h('div', { class: 'segs', role: 'radiogroup', 'aria-label': '有效期' }),
      customDays: h('input', { type: 'number', min: '1', max: '365', step: '1', inputmode: 'numeric', 'aria-label': '自定义天数', placeholder: '自定义天数（1–365）',
        oninput: e => { edit(); pk.days = e.target.value ? null : pk.days ?? 7; drawDays(); update(); } }),
      hint: h('p', { class: 'hint' }), notice: h('div', { 'aria-live': 'polite' }), result: h('div', {}),
      confirm: h('dl', { class: 'facts sum' }), status: h('div', { 'aria-live': 'polite' }),
      issue: h('button', { class: 'btn', type: 'button', onclick: issue }, '发出红包'), cancel: h('button', { class: 'btn quiet', type: 'button', onclick: () => dialog.cancel() }, '取消'),
      list: h('ul', { class: 'glist' }), viewing: h('div', {}),
    };
    form.picker = createPicker({ label: 'Agent', onPick: item => { edit(); choose(item.key); } });
    form.total.value = '';
    form.slider.disabled = true;
    pk = { m, form, tab: 'new', sources: null, sourcesProblem: null, agent: null, estimate: null, estimateSeq: 0, edited: false, shares: 1, customShares: false, days: 7,
      dirty: false, busy: false, entry: null, made: null, viewing: null, copy: null, problem: null, list: null, listProblem: null, revoking: new Set(),
      writingOff: new Set(), issuing: null };
    dialog.heading.textContent = env.multi ? `发红包 · ${m.name}` : '发红包';
    fill(dialog.body, h('div', { class: 'stack' }, form.tabs, form.newPane, form.sentPane));
    // 底栏：左「取消」，右「发出红包」（对齐后的合计写在按钮上）。
    fill(dialog.foot, form.confirm, form.status, h('div', { class: 'actions' }, form.cancel, h('span', { class: 'spacer' }), form.issue));
    fill(form.newPane, h('div', { class: 'stack scope-form' },
      h('div', { class: 'form-sec' }, h('h4', { class: 'sub-head' }, '选择 Agent'), form.picker.node, form.hint),
      h('div', { class: 'form-sec' }, h('h4', { class: 'sub-head' }, '份数'), form.shares, form.customShares),
      h('div', { class: 'form-sec' }, h('h4', { class: 'sub-head' }, '总额（美元）'), form.total, form.slider, form.calc, form.align),
      h('div', { class: 'form-sec' }, h('h4', { class: 'sub-head' }, '有效期'), form.days, form.customDays, h('p', { class: 'g-sub' }, '自定义：1–365 天')),
      form.notice), form.result);
    fill(form.sentPane, form.viewing, form.list);
    // 准入只按打开前已有的层判定（上面的 canShow）：先显示再恢复未结案的签发，恢复出的忙碌（后台重试在途）不再拦它显示。
    dialogs.show(dialog, { trigger });
    restore(pk);
    drawTabs(); drawShares(); drawDays(); drawSources(); update(); drawList();
    const mine = pk;
    ask(m, 'packets.sources').then(({ sources }) => { mine.sources = sources; }, e => { mine.sourcesProblem = `读不到这台电脑的 Agent：${e.message}`; })
      .then(() => { if (pk === mine) { drawSources(); update(); } });
    readList(mine);
  }

  // 这台签发机上还有没结案的签发（关过弹层再打开）：先恢复它——锁定的参数、原 requestId、状态与查回，原请求结案前不能再签一个新的。
  function restore(mine) {
    const entry = writes.all().find(e => e.pending.operation === 'packets.issue' && e.path.member === mine.m.id && ['pending', 'unconfirmed'].includes(e.pending.state));
    if (!entry) return;
    const { agent, sourceKind, perShareMicroUsd, shares, days, packetId } = entry.pending.input;
    Object.assign(mine, { entry, issuing: packetId, agent: `${sourceKind}:${agent}`, shares, customShares: !SHARE_PRESETS.includes(shares), days: PACKET_DAYS.includes(days) ? days : null });
    mine.form.total.value = centsUsd(perShareMicroUsd * shares / CENT);
    if (mine.customShares) mine.form.customShares.value = String(shares);
    if (mine.days === null) mine.form.customDays.value = String(days);
  }
  // 结果无法确认的签发：用户核对过才放开，之后的签发是新的 packetId 与 requestId。
  function release() {
    const { entry } = pk;
    Object.assign(pk, { entry: null, issuing: null });
    writes.dismiss(entry.pending.requestId);
    drawShares(); drawDays(); syncSlider(); update();
  }

  // 任一表单项一编辑：上次没成的 packetId 作废（改了又改回原值也算新的一份）。
  function edit() { pk.dirty = true; pk.issuing = null; pk.problem = null; }
  const frozen = () => pk.busy || Boolean(pk.entry || pk.made);

  // 分栏、份数、有效期的选项各带稳定标识：点了（或键盘触发）重画后，焦点回到重画出的同一个选项。
  function drawTabs() {
    keepFocus(() => fill(pk.form.tabs, [['new', '发新红包'], ['sent', '已发记录']].map(([id, label]) => h('button', { type: 'button', role: 'tab', class: pk.tab === id ? 'on' : '', 'aria-selected': String(pk.tab === id),
      'data-focus-id': `packet-tab:${id}`, onclick: () => { pk.tab = id; drawTabs(); update(); if (id === 'sent') readList(pk); } }, label))));
    pk.form.newPane.hidden = pk.tab !== 'new';
    pk.form.sentPane.hidden = pk.tab !== 'sent';
  }
  function drawSources() {
    const { form } = pk;
    if (pk.sourcesProblem) return form.picker.set([], pk.sourcesProblem);
    form.picker.set(pk.sources === null ? null : pk.sources.map(one => ({ key: `${one.kind}:${one.id}`, type: 'agent', id: one.id, name: one.title,
      sub: one.kind === 'borrowed' ? `借自 ${one.friendName}` : '本机原生', holderName: one.kind === 'borrowed' ? `借自 ${one.friendName}` : `本机 · ${pk.m.name}`, why: one.problem ?? '', raw: one })));
    form.picker.select(pk.agent);
  }
  function drawShares() {
    const { form } = pk;
    keepFocus(() => fill(form.shares, SHARE_PRESETS.map(n => h('button', { type: 'button', role: 'radio', class: !pk.customShares && pk.shares === n ? 'on' : '', 'aria-checked': String(!pk.customShares && pk.shares === n), disabled: frozen(),
      'data-focus-id': `packet-shares:${n}`, onclick: () => { if (pk.shares !== n || pk.customShares) edit(); pk.shares = n; pk.customShares = false; form.customShares.value = ''; drawShares(); syncSlider(); update(); } }, `${n} 份`))));
  }
  function drawDays() {
    const { form } = pk;
    keepFocus(() => fill(form.days, PACKET_DAYS.map(days => h('button', { type: 'button', role: 'radio', class: pk.days === days ? 'on' : '', 'aria-checked': String(pk.days === days), disabled: frozen(),
      'data-focus-id': `packet-days:${days}`, onclick: () => { if (pk.days !== days || form.customDays.value !== '') edit(); pk.days = days; form.customDays.value = ''; drawDays(); update(); } }, `${days} 天`))));
  }

  // 每次选 Agent 一个递增序号，只认最新那次的推算：快速换 Agent（含 A→B→A）时先发的晚到不算。
  async function choose(value) {
    const mine = pk, seq = ++mine.estimateSeq;
    Object.assign(mine, { agent: value, estimate: null });
    mine.form.picker.select(value);
    syncSlider(); update();
    const source = sourceOf(value);
    if (!source) return;
    let estimate;
    try { estimate = await ask(mine.m, 'packets.estimate', { agent: source.id, sourceKind: source.kind }, undefined, 30_000); }
    catch (e) { estimate = { error: e.message }; }
    if (pk !== mine || seq !== mine.estimateSeq) return;
    mine.estimate = estimate;
    // 用户动过总额、或已提交过还待重试：推算只更新滑杆上限与提示，不改总额。
    if (!mine.edited && !mine.issuing && !frozen() && sliderGrid().usable) mine.form.total.value = onGrid(Math.min(estimate.estimatedRemainingMicroUsd / MICRO_USD, estimate.ceilingUsd));
    syncSlider(); update();
  }
  // 选中的来源的 Agent 名与持有机名（来源还没读到是空的）。
  function namesOf(mine) {
    const source = mine.sources?.find(one => `${one.kind}:${one.id}` === mine.agent);
    return source ? { agentName: source.title, holderName: source.kind === 'borrowed' ? `${mine.m.name}（转发借自 ${source.friendName}）` : mine.m.name } : {};
  }
  const sourceOf = value => { const at = value?.indexOf(':') ?? -1; return at < 0 ? null : { kind: value.slice(0, at), id: value.slice(at + 1) }; };
  // 滑杆的网格：N 份时一格 N 美分；上限是推算上限往下取到 N 美分的整数倍。没有推算上限、或上限不到一格就没有可停的档位。
  function sliderGrid() {
    const n = Number.isSafeInteger(pk.shares) && pk.shares > 0 ? pk.shares : 1;
    const ceiling = pk.estimate?.ceilingUsd ? Math.floor(Math.round(pk.estimate.ceilingUsd * 100) / n) * n : null;
    return { n, ceiling, usable: ceiling !== null && ceiling >= n };
  }
  function onGrid(value) {
    const { n, ceiling } = sliderGrid();
    return centsUsd(Math.min(Math.max(n, Math.round(Math.round(Number(value) * 100) / n) * n), ceiling));
  }
  function syncSlider() {
    const { form } = pk, { n, ceiling, usable } = sliderGrid();
    form.slider.disabled = !usable || frozen();
    form.slider.setAttribute('min', centsUsd(n));
    form.slider.setAttribute('step', centsUsd(n));
    if (!usable) return form.slider.removeAttribute('max');
    form.slider.setAttribute('max', centsUsd(ceiling));
    form.slider.value = onGrid(form.total.value || 0);
  }
  // 按表单现值算出要发的：份数先定，每份按整美分对齐；不合规给 problem。
  function draft() {
    const { form } = pk, total = Number(form.total.value), { shares } = pk, days = pk.days ?? Number(form.customDays.value);
    if (!pk.agent) return { problem: '先选一个 Agent' };
    if (shares === null) return { problem: '先选份数，或填写自定义份数' };
    if (!Number.isSafeInteger(shares) || shares < 1) return { problem: '份数须是正整数' };
    if (!(total > 0)) return { problem: '总额须大于 0' };
    const cents = centsOf(form.total.value);
    if (cents === null) return { problem: '总额最多精确到美分（两位小数）' };
    if (!Number.isSafeInteger(cents * CENT)) return { problem: '总额超出可表示的范围' };
    if (!Number.isSafeInteger(days) || days < 1 || days > 365) return { problem: '有效天数须是 1 到 365 的整数' };
    try { return { ...alignPacketBudget({ totalMicroUsd: cents * CENT, shares }), days, totalMicroUsd: cents * CENT }; }
    catch (e) { return { problem: e.message }; }
  }
  // 轻量更新：金额换算、对齐说明、确认区、按钮与冻结；不重建任何输入框。
  function update() {
    if (!pk) return;
    const d = draft(), { form } = pk, lock = frozen();
    for (const control of [form.total, form.customShares, form.customDays]) control.disabled = lock;
    form.slider.disabled = lock || !sliderGrid().usable;
    form.picker.setFrozen(lock);
    for (const seg of [...form.shares.children, ...form.days.children]) seg.disabled = lock;
    form.hint.className = pk.estimate?.error ? 'error' : 'hint';
    form.hint.textContent = pk.estimate?.error ? `读不到推算：${pk.estimate.error}，可直接手输总额` : pk.estimate?.hint ?? (pk.agent ? '正在推算可分享的额度…' : '');
    const ready = d.perShareMicroUsd !== undefined;
    form.calc.textContent = ready ? `每份 ${usd(d.perShareMicroUsd)} × ${d.shares} 份 = 实际总额 ${usd(d.actualTotalMicroUsd)}` : '';
    form.align.textContent = ready ? alignNote(d) ?? '' : '';
    form.align.hidden = !ready || !d.adjusted;
    fill(form.notice, pk.problem ? h('p', { class: 'error', role: 'alert' }, pk.problem) : null);
    // 结果不明的签发：Agent 与持有机按提交时记下的快照说，此刻的目录读不到或那个 Agent 已经没了也不退成「Agent」「—」。
    const show = pk.tab === 'new' && !pk.made, entry = pk.entry, names = entry?.meta.agentName ? entry.meta : namesOf(pk);
    // 结果不明的签发：确认栏复述它锁定的参数，不是表单此刻的值。
    const lockedInput = entry?.pending.input, fact = lockedInput ? { shares: lockedInput.shares, perShareMicroUsd: lockedInput.perShareMicroUsd, actualTotalMicroUsd: lockedInput.perShareMicroUsd * lockedInput.shares, days: lockedInput.days } : ready ? d : null;
    if (show) {
      fillConfirm(form.confirm, { audienceLabel: '分发方式', audience: '红包分享码（好友识别后领取，每人一份）',
        resource: names.agentName ? `Agent · ${names.agentName}` : pk.agent ? 'Agent' : '', holder: names.holderName,
        scope: '每份额度内借用这个 Agent',
        extra: [['份数 × 每份 = 实际总额', fact ? `${fact.shares} × ${usd(fact.perShareMicroUsd)} = ${usd(fact.actualTotalMicroUsd)}` : ''],
          ['有效期', fact ? `${fact.days} 天 · 预计 ${formatTime(Date.now() + fact.days * DAY_MS)} 到期` : '']] });
    } else fill(form.confirm);
    fill(form.status, show && entry && !pk.busy ? h('div', { class: 'note-box', role: 'status' }, h('p', {}, writeNote(entry)), h('p', { class: 'g-sub mono selectable' }, `请求号 ${entry.pending.requestId}`),
      h('div', { class: 'actions' }, entry.pending.state === 'pending' ? h('button', { class: 'btn quiet small', type: 'button', disabled: entry.busy, onclick: () => writes.lookup(entry.pending.requestId) }, '查回')
        : h('button', { class: 'btn quiet small', type: 'button', onclick: release }, '已核对，开始新签发')))
      : show && d.problem && pk.agent ? h('p', { class: 'hint' }, d.problem) : null);
    form.issue.hidden = form.cancel.hidden = !show;
    form.issue.disabled = lock || Boolean(d.problem);
    // 结果待确认时已没有可取消的草稿，退出改称「关闭」。
    form.cancel.textContent = entry ? '关闭' : '取消';
    form.cancel.disabled = busy();
    dialogs.sync();
    form.issue.textContent = pk.busy ? '正在签发…' : pk.entry ? '结果待确认' : d.adjusted ? `按 ${usd(d.actualTotalMicroUsd)} 发出` : '发出红包';
    drawResult();
  }

  async function issue() {
    const mine = pk, d = draft();
    if (!mine || frozen() || d.problem) return;
    Object.assign(mine, { busy: true, problem: null });
    // 置忙之后的每一步都在 try 里：哪一步抛错都要解除忙碌、写出原因，按钮不能停在「正在签发…」。
    try {
      update();
      const source = sourceOf(mine.agent);
      mine.issuing ??= uuidV4();
      // 红包按本次表单定下的 packetId 幂等（正本已有同号同参的给回原来那个），重发不会多签一个：照旧自动重发。
      const entry = await writes.submit({ operation: 'packets.issue', member: mine.m, type: 'packet', wait: 60_000, meta: namesOf(mine), autoRetry: true,
        input: { agent: source.id, sourceKind: source.kind, perShareMicroUsd: d.perShareMicroUsd, shares: d.shares, days: d.days, packetId: mine.issuing } });
      settle(mine, entry);
    } catch (e) { mine.problem = e?.message ?? String(e); }
    finally {
      mine.busy = false;
      if (pk === mine) { drawShares(); drawDays(); update(); }
    }
  }
  function settle(mine, entry) {
    const { state } = entry.pending;
    if (state === 'done') { Object.assign(mine, { made: entry.pending.outcome, entry: null, copy: null, issuing: null }); readList(mine); }
    else if (state === 'failed') Object.assign(mine, { entry: null, problem: entry.pending.error });
    else mine.entry = entry;
  }

  // ---- 结果交付 ----
  function qr(code) {
    try { return h('div', { class: 'qr' }, qrSvg(code, '红包分享二维码')); }
    catch (e) { return h('p', { class: 'error', role: 'alert' }, `二维码画不出来：${e?.message ?? String(e)}，请复制分享码发给好友`); }
  }
  // 分享码、二维码与复制只在此刻还可分享时给（与菜单同一条件）；有效回读确认不能再领的只留结果说明与退出。
  function delivery(packet, onAgain) {
    const total = packet.actualTotalMicroUsd ?? packet.perShareMicroUsd * packet.shares, live = shareable(pk, packet), copy = live && pk.copy?.packet === packet ? pk.copy : null;
    return h('div', { class: 'stack result' },
      h('p', { class: 'ok' }, `已发出：${packet.agentName}`),
      h('dl', { class: 'facts' }, h('dt', {}, '每份'), h('dd', {}, usd(packet.perShareMicroUsd)), h('dt', {}, '份数'), h('dd', {}, `${packet.shares} 份`),
        h('dt', {}, '实际总额'), h('dd', {}, usd(total)), h('dt', {}, '正式到期'), h('dd', {}, `${formatTime(packet.expiresAt)}（${daysLeft(packet.expiresAt)}）`)),
      live ? qr(packet.code) : null,
      live ? h('div', { class: 'code-line mono selectable', 'aria-label': '红包分享码' }, h('span', { class: 'truncate' }, packet.code)) : null,
      h('div', { class: 'line' }, live ? h('button', { class: 'btn', type: 'button', onclick: () => copyCode(packet) }, copy?.ok ? '已复制' : '复制分享码') : null, onAgain),
      copy ? h('p', { class: copy.ok ? 'ok' : 'error', role: 'status' }, copy.ok ? '分享码已复制' : `复制失败：${copy.error}`) : null,
      h('p', { class: 'hint center' }, live ? '把分享码或二维码发给好友，对方在 Coda 客户端里识别后领取；每人限领一份。'
        : pk.revoking.has(packet.packetId) ? '正在收回这个红包，暂时不能分享。'
        : holderOf(pk.m).checks.has(packet.packetId) ? '结果待确认，暂时不能分享。请到「已发记录」核对结果。'
        : `这个红包${(PACKET_STATUS[stateOf(pk, packet).status] ?? PACKET_STATUS.expired)[0]}，分享码已不能再领取，不要再发给别人。`));
  }
  function drawResult() {
    const { form } = pk;
    fill(form.result, pk.made ? delivery(pk.made, h('button', { class: 'btn quiet', type: 'button', onclick: () => { pk.made = null; pk.copy = null; update(); } }, '再发一个')) : null);
    form.newPane.children[0].hidden = Boolean(pk.made);
    fill(form.viewing, pk.viewing ? delivery(pk.viewing, h('button', { class: 'btn quiet', type: 'button', onclick: () => { pk.viewing = null; update(); } }, '收起')) : null);
  }
  async function copyCode(packet) {
    const mine = pk;
    if (!shareable(mine, packet)) return;
    try { await env.coda.copy(packet.code); mine.copy = { packet, ok: true }; } catch (e) { mine.copy = { packet, ok: false, error: e?.message ?? String(e) }; }
    if (pk === mine) update();
  }

  // ---- 已发记录 ----
  // 每次读一个这台签发机上递增的代次：比已落下的那次更早发出的读晚到了（旧快照）就丢掉。读失败的留着这一页上次读成的列表、写明读失败。
  // 读成了的了结在它发出之前就等着核对的红包：提示按读到的这一行改写（收回看还没收回完，核销按原来那一轮还在不在待核算），解开它的收回与核销。
  // 读到能再收回、再核销不等于原来那次成了：确认了的提示才拿掉。
  async function readList(mine) {
    const holder = holderOf(mine.m), gen = ++holder.gen;
    holder.reading.add(gen);
    let list = null, problem = null;
    try { list = (await ask(mine.m, 'packets.list')).packets; } catch (e) { problem = `读不到发过的红包：${e.message}`; }
    holder.reading.delete(gen);
    // 已关掉的那次弹层的读晚到：只算读完了，不推进代次、不了结核对，留给此刻开着的弹层自己的读。
    if (pk !== mine) { if (pk?.m.id === mine.m.id) drawList(); return; }
    if (gen >= holder.shown) {
      holder.shown = gen;
      if (problem) mine.listProblem = problem;
      else {
        Object.assign(mine, { list, listProblem: null });
        for (const [id, fact] of holder.facts) if (gen >= fact.need) holder.facts.delete(id);
        holder.offs = holder.offs.filter(off => gen < off.need);
        for (const [id, check] of holder.checks) {
          if (gen < check.need) continue;
          holder.checks.delete(id);
          if (check.kind === 'revoke') holder.revokeErrors.set(id, `${checkHead(check)}；重读的列表显示这个红包还没收回完，确认不了那次做到了哪：可再点「收回」，按红包号只接着收没收回的`);
          else {
            const row = list.find(packet => packet.packetId === id);
            if (!row || (row.unresolved ?? []).some(round => sameRound(round, check.round))) markOff(holder, id, check.round, `${checkHead(check)}；重读的列表里这一轮仍待核算，可再核销这一轮`, gen + 1);
          }
        }
        // 列表确认已收回完的（收回的回执可能丢了）：那一行的收回提示作废。
        for (const packet of list) if (packet.status === 'revoked') holder.revokeErrors.delete(packet.packetId);
        // 列表确认哪一轮已不待核算（核销的回执可能丢了）：只拿掉那一轮的核销提示，别的轮次还待核算的照旧；提示落下之前发出的读不算数。
        for (const packet of list) {
          const errors = holder.writeOffErrors.get(packet.packetId);
          if (errors) holder.writeOffErrors.set(packet.packetId, errors.filter(one => gen < one.need || (packet.unresolved ?? []).some(round => sameRound(round, one.round))));
        }
      }
    }
    if (pk?.m.id === mine.m.id) { drawList(); drawResult(); }
  }
  function view(packet, copy) {
    env.closeMenu();
    if (!shareable(pk, packet)) return;
    Object.assign(pk, { viewing: packet, copy: null });
    update();
    drawList();
    if (copy) copyCode(packet);
  }
  // 收回与核销的失败分三种说：明确拒绝（effects: none，什么也没做）、只做了一部分（effects: some，正本说清了做到哪）、
  // 结果不明（超时、没回应）——不明的不说成没成，先看收回或核销后重读的列表此刻的状态，再决定要不要再点。
  // 收回按红包号（packetId）幂等，再点只会接着收同一个红包没收回的那几份。同一个红包同一时间只有一个收回或核销在途。
  const failure = (e, { refused, partial }) => (e.refused ? `${refused}：${e.message}` : `${partial}：${e.message}`);
  const unknown = e => !e.refused && e.effects !== 'some';
  // 结果不明的收回、核销：这个红包锁到随后发出的一次列表读成功落下；菜单重画、更早发出的读晚到都不解锁，读失败的留着待确认提示与只读的「核对结果」（只重读列表）。
  // 别的红包不受影响。
  const writable = (mine, id) => !mine.revoking.has(id) && !mine.writingOff.has(id) && !holderOf(mine.m).checks.has(id);
  // 一个红包此刻按什么给操作：此刻列表里的那一行（没列到就用菜单当时那一行，如刚发出的），再盖上回执已证明的状态与已核销的轮次。旧菜单、旧回调也按它判。
  // 能核销的轮次：收回未完成（revoking）的只留「继续收回」，不给核销。
  function stateOf(mine, packet) {
    const holder = holderOf(mine.m), row = mine.list?.find(one => one.packetId === packet.packetId) ?? packet;
    const status = row.status === 'revoked' ? 'revoked' : holder.facts.get(packet.packetId)?.status ?? row.status;
    return { status, rounds: status === 'revoking' ? [] : (row.unresolved ?? []).filter(round => !holder.offs.some(off => sameRound(off.round, round))) };
  }
  // 分享码此刻还能给出去（菜单、查看、复制共用）：没有收回在途、没有待核对的写，此刻还可领，且有分享码。
  const shareable = (mine, packet) => !mine.revoking.has(packet.packetId) && !holderOf(mine.m).checks.has(packet.packetId)
    && stateOf(mine, packet).status === 'active' && Boolean(packet.code);
  // 只收起已发记录里的查看区。签发结果保留，分享能力随 shareable 重算，点「再发一个」才回到表单。
  function fold(mine, id) {
    if (mine.viewing?.packetId === id) mine.viewing = null;
    if (mine.copy?.packet.packetId === id) mine.copy = null;
  }
  const checkHead = check => (check.kind === 'revoke' ? `收回结果待确认：没有收到明确答复，可能已经收回（${check.message}）` : `核销结果待确认：没有收到明确答复，可能已经记下（${check.message}）`);
  function checkText(holder, check) {
    const what = check.kind === 'revoke' ? '收回' : '核销或收回';
    return `${checkHead(check)}；${[...holder.reading].some(gen => gen >= check.need) ? `正在重读列表核对，读到之前不能再${what}`
      : `列表还没读到，读到之前不能再${what}：点「核对结果」重读`}`;
  }
  function settleWrite(mine, packet, check) {
    const holder = holderOf(mine.m);
    if (check) {
      // 待确认的那一行只要红包号和名字：不留分享码、领取明细与用量。
      holder.checks.set(packet.packetId, { ...check, need: holder.gen + 1, packet: { packetId: packet.packetId, agentName: packet.agentName } });
      fold(mine, packet.packetId);
    }
    readList(mine);
    if (pk === mine) { drawList(); drawResult(); }
  }
  async function revoke(packet) {
    const mine = pk;
    env.closeMenu();
    if (!writable(mine, packet.packetId) || stateOf(mine, packet).status === 'revoked') return;
    mine.revoking.add(packet.packetId);
    fold(mine, packet.packetId);
    drawResult();
    drawList();
    const holder = holderOf(mine.m);
    let check = null, status = null;
    try { await ask(mine.m, 'packets.revoke', { packet: packet.packetId }, undefined, 30_000); holder.revokeErrors.delete(packet.packetId); status = 'revoked'; }
    catch (e) {
      if (unknown(e)) { check = { kind: 'revoke', message: e.message }; holder.revokeErrors.delete(packet.packetId); }
      else {
        holder.revokeErrors.set(packet.packetId, failure(e, { refused: '没有收回', partial: '收回未完成' }));
        // 只做了一部分（revoke_incomplete）：已停止新领，只留「继续收回」。
        if (!e.refused) status = 'revoking';
      }
    }
    mine.revoking.delete(packet.packetId);
    if (status) holder.facts.set(packet.packetId, { status, need: holder.gen + 1 });
    settleWrite(mine, packet, check);
  }
  async function writeOff(packet, round) {
    const mine = pk;
    env.closeMenu();
    if (!writable(mine, round.packetId) || !stateOf(mine, packet).rounds.some(one => sameRound(one, round))) return;
    mine.writingOff.add(round.packetId);
    drawList();
    const holder = holderOf(mine.m);
    let check = null;
    try {
      await ask(mine.m, 'packets.writeOff', { grant: round.grantId, providerId: round.providerId, executionId: round.executionId }, undefined, 30_000);
      markOff(holder, round.packetId, round);
      holder.offs.push({ round: roundKey(round), need: holder.gen + 1 });
    } catch (e) {
      if (unknown(e)) { check = { kind: 'writeOff', round: roundKey(round), message: e.message }; markOff(holder, round.packetId, round); }
      else markOff(holder, round.packetId, roundKey(round), failure(e, { refused: '没有核销', partial: '核销已记下、还没落账' }), holder.gen + 1);
    }
    mine.writingOff.delete(round.packetId);
    settleWrite(mine, packet, check);
  }
  function packetRow(packet) {
    const holder = holderOf(pk.m), check = holder.checks.get(packet.packetId), checking = Boolean(check);
    const busy = pk.revoking.has(packet.packetId) || pk.writingOff.has(packet.packetId);
    // 待确认、收回与各轮核销的提示各占一行、可换行（行内的 scope 区，不进单行省略的副标题），核销的逐条标明是哪一轮，互不遮盖。
    const notes = [check && `${check.round ? `${roundLabel(check.round)}：` : ''}${checkText(holder, check)}`, holder.revokeErrors.get(packet.packetId),
      ...(holder.writeOffErrors.get(packet.packetId) ?? []).map(one => `${roundLabel(one.round)}：${one.text}`)].filter(Boolean);
    const mine = pk, { status, rounds } = stateOf(mine, packet);
    // 待核对的只留只读的「核对结果」：不写、不给分享码。
    const menu = checking ? [{ label: '核对结果', note: '只重读列表，不再收回或核销', run: () => { env.closeMenu(); readList(mine); drawList(); } }] : [
      ...rounds.map(round => ({ label: '人工核销（按 $0 解除待核算）',
        note: `${formatTime(round.updatedAt)} · ${roundLabel(round)}`, run: () => writeOff(packet, round) })),
      ...shareable(mine, packet) ? [{ label: '复制分享码', run: () => view(packet, true) }, { label: '查看分享码与二维码', run: () => view(packet, false) }] : [],
      ...status === 'revoked' ? [] : [status === 'revoking'
      ? { label: '继续收回', note: '还有已领的没收回完', danger: true, run: () => revoke(packet) }
      : { label: '收回', note: '已领的也一并停用', danger: true, run: () => revoke(packet) }]];
    return env.shareRow({ key: `pk:${packet.packetId}`, name: packet.agentName, busy,
      sub: packet === check?.packet ? null : `每份 ${usd(packet.perShareMicroUsd)} × ${packet.shares} · 已领 ${packet.shares - packet.remainingShares} 份 · ${formatTime(packet.expiresAt)} 过期${rounds.length ? ` · ${rounds.length} 轮待核算` : ''}`,
      scope: notes.length ? notes.map(text => h('span', { class: 'g-sub error' }, text)) : null,
      badge: busy ? [pk.writingOff.has(packet.packetId) ? '核销中' : '收回中', 'busy'] : checking ? ['结果待确认', 'busy'] : rounds.length ? ['待核算', 'conflict']
        : PACKET_STATUS[status] ?? PACKET_STATUS.expired,
      menu: menu.length ? menu : null });
  }
  function drawList() {
    if (!pk) return;
    // 收回、核销的起止都经这里重画：底栏「取消／关闭」与标题栏关闭一起跟着在途写入走（切到「发新红包」时底栏就在眼前）。
    pk.form.cancel.disabled = busy();
    dialogs.sync();
    // 读不到列表时，留着这一页上次读成的列表（别的红包照常能操作），写明读失败；关过弹层再开、还没读成过的，等核对的红包按留着的展示信息列出。
    const base = pk.list ?? [], { checks } = holderOf(pk.m);
    const kept = [...checks].filter(([id]) => !base.some(packet => packet.packetId === id)).map(([, check]) => check.packet), rows = [...base, ...kept];
    fill(pk.form.list, pk.listProblem ? [h('li', { class: 'error g-empty' }, pk.listProblem), ...rows.map(packetRow)]
      : pk.list === null ? [h('li', { class: 'empty g-empty' }, '正在读取…'), ...kept.map(packetRow)]
        : rows.length ? rows.map(packetRow) : h('li', { class: 'empty g-empty' }, '还没有发过红包'));
  }


  return {
    dialog, open,
    hasEdits: () => pk?.dirty,
    drawList,
    onWrite(entry) { if (pk && pk.entry === entry) { if (!entry.busy) settle(pk, entry); drawShares(); drawDays(); update(); } },
  };
}
