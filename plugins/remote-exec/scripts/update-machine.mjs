// 流程「更新机器」（.coda/capabilities/update-machine.bpmn）的两步。`coda self`、`coda call` 凭步骤的令牌认成本插件。
//   check   按 TARGET 找到机器，查它有什么可更新（WHAT：backend 或 plugins），给出卡片内容与这一次的更新编号。
//   update  本人在卡上确认之后：发起那次更新，再凭编号查到它有结局为止。
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { coda, writeOutputs } from './step.mjs';

const KIND = 'remote-exec/machine@1';
const NAMES = { backend: ' Coda 后端', plugins: '已装插件' };

// 名字、记录 ID、coda:// 地址都认；好友的机器省掉「#尾号」也认，重名时不猜。
export function findMachine(machines, target) {
  const text = target.trim(), id = /^coda:\/\/[^/]+(?:\/[^/]+)*\/([^/?]+)/.exec(text)?.[1] ?? text;
  for (const match of [one => one.id === id, one => one.name === text, one => one.friend && one.name.replace(/#\d+$/, '') === text]) {
    const found = machines.filter(match);
    if (found.length === 1) return { machine: found[0] };
    if (found.length) return { reason: `有 ${found.length} 台机器叫 ${text}，请写记录 ID：${found.map(one => `${one.name}（${one.id}）`).join('、')}` };
  }
  return { reason: `没有找到远程执行机器 ${text}：现有 ${machines.map(one => one.name).join('、') || '（没有）'}` };
}

// 后端版本号是 <提交时间>-<提交>-<摘要>，写成人能比较的样子。
export const shownVersion = version => {
  const [, y, mo, d, h, mi, commit] = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)\d\d-([0-9a-f]{7})/.exec(version ?? '') ?? [];
  return y ? `${y}-${mo}-${d} ${h}:${mi}（${commit}）` : version || '（未知版本）';
};

// 卡片一个字段写得下的字数（上限 16384）、版本变化最多分几页，与一次更新最多几个插件（操作 update 的上限）。
const FIELD = 16_000, PAGES = 4, AT_ONCE = 200;
// 一段说明写进一个字段：写不下的整行略去，注明还有几行。
function within(lines) {
  let size = 0, count = 0;
  while (count < lines.length && (size += lines[count].length + 1) <= FIELD - 40) count++;
  return [...lines.slice(0, count), ...(count < lines.length ? [`……另有 ${lines.length - count} 条没有列出`] : [])].join('\n');
}

// 这次会改什么：`{ input, pages, left }`，没有可更新的给 `{ reason }`。`input` 里的每一个都在 `pages` 上有完整的一行：
// 写不进卡片的不放进这次更新，和更新不了的一起写在 `left` 里。
export function planOf(what, found) {
  if (what === 'backend') {
    const { state, from, to, message, channel } = found.backend;
    if (state !== 'available') return { nothing: state === 'current', reason: state === 'current' ? `后端已是最新：${shownVersion(from)}` : `后端更新不了：${message}` };
    return { input: { to }, pages: [`Coda 后端（${channel === 'preview' ? '预览版' : '正式版'}）\n${shownVersion(from)} → ${shownVersion(to)}`], left: '' };
  }
  const ready = found.plugins.filter(one => one.outcome === 'available'), other = found.plugins.filter(one => ['blocked', 'failed'].includes(one.outcome));
  const pages = [], chosen = [];
  for (const one of ready) {
    const line = `${one.id}  ${one.from} → ${one.to}`, page = pages.at(-1);
    if (chosen.length === AT_ONCE || line.length > FIELD) continue;
    if (page !== undefined && page.length + 1 + line.length <= FIELD) pages[pages.length - 1] = `${page}\n${line}`;
    else if (pages.length < PAGES) pages.push(line);
    else continue;
    chosen.push({ id: one.id, target: one.target });
  }
  const later = ready.length - chosen.length;
  const left = within([...(later ? [`另有 ${later} 个可更新的插件在这张卡片上写不下，这次不更新：更新完再发起一次`] : []), ...other.map(one => `${one.id}：${one.message ?? one.outcome}`)]);
  if (!chosen.length) return { nothing: !left, reason: ['没有可更新的插件', left].filter(Boolean).join('\n') };
  return { input: { plugins: chosen }, pages, left };
}

// 确认卡的字段。
export const cardFields = ({ pages, left }) => [
  ...pages.map((text, i) => ({ id: `changes-${i + 1}`, type: 'code', label: pages.length > 1 ? `版本变化（${i + 1}/${pages.length}）` : '版本变化', text })),
  ...(left ? [{ id: 'left', type: 'code', label: '这次不更新', text: left }] : []),
  { id: 'note', type: 'text', label: '不更新的理由', required: false, maxLength: 2000 }];

async function check() {
  const { WHAT: what, TARGET: target = '' } = process.env;
  const stop = (result, reason) => { writeOutputs({ result, reason, id: '', name: '', input: '', fields: '[]' }); console.log(reason); };
  if (!Object.hasOwn(NAMES, what)) return stop('failed', 'what 须是 backend（Coda 后端）或 plugins（已装插件）');
  const listed = coda(['self', 'machines']);
  if (!listed.ok) return stop('failed', listed.reason);
  const { machine, reason } = findMachine(listed.value.machines, target);
  if (!machine) return stop('failed', reason);
  const read = coda(['call', KIND, machine.id, 'updates', '{}'], 180_000);
  if (!read.ok) return stop('failed', explained(read, machine));
  const plan = planOf(what, read.value);
  if (!plan.input) return stop(plan.nothing ? 'nothing' : 'failed', `${machine.name}：${plan.reason}`);
  writeOutputs({ result: 'ask', reason: '', id: machine.id, name: machine.name, input: JSON.stringify({ what, updateId: randomUUID(), ...plan.input }),
    fields: JSON.stringify(cardFields(plan)) });
}

// 对方版本太旧时说清楚，不退回用执行命令去更新。
export function explained({ code, reason }, { name, friend }) {
  if (['not_found', 'unsupported', 'invalid_input'].includes(code)) return `${name} 上的远程执行插件太旧，还不支持更新：请先在那台机器上更新 Coda 后端与远程执行插件（${reason}）`;
  if (code === 'holder_outdated') return `${name} 是好友授来的，对方的好友插件版本太旧，还不支持更新：请对方把好友插件更新到 0.48.0 及以上，再在「修改范围」里打开「包含更新」`;
  if (code === 'update_not_granted') return `${name} 是好友授来的，授权没有包含更新：请对方在「修改范围」里打开「包含更新」（仅限目录的授权不能包含）`;
  return friend || !reason.includes(name) ? `${name}：${reason}` : reason;
}

// 等多久：后端要下载、切换、重启；插件要逐个取包。好友那边每分钟收的请求有限，问得越来越慢。
const WAIT = { backend: 25 * 60_000, plugins: 20 * 60_000 }, FIRST = 5_000, MOST = 30_000;
// 发起的回答丢了时，可能还没轮到它登记：连着这么多次都说没有这次更新才算数。
const UNKNOWN_TIMES = 3;

/** 等这次更新有结局。`ask()` 查一次，给 `{ ok, value }`。机器重启期间查不到，接着等。 */
export async function settled(ask, { wait, now = Date.now, pause = sleep }) {
  const until = now() + wait;
  let missing = 0, last = '';
  for (let delay = FIRST; now() < until; delay = Math.min(delay * 1.5, MOST)) {
    await pause(delay);
    const read = ask(), update = read.value?.update;
    if (!read.ok) { last = read.reason; continue; }
    if (update?.state === 'done' || update?.state === 'failed') return update;
    if (update?.state === 'running') { missing = 0; continue; }
    last = update?.message ?? '';
    if (update?.what || ++missing >= UNKNOWN_TIMES) return { state: 'unknown', message: last, ...(update?.plugins ? { plugins: update.plugins } : {}) };
  }
  return { state: 'unknown', message: last ? `一直没有等到结果：${last}` : '一直没有等到结果' };
}

const told = update => [update.message, ...(update.plugins ?? []).map(one => `${one.id}：${one.outcome === 'updated' ? `${one.from} → ${one.to}` : one.message ?? one.outcome}`)].filter(Boolean).join('\n');

async function update() {
  const { ID: id, NAME: name, INPUT } = process.env, input = JSON.parse(INPUT), what = NAMES[input.what];
  const end = (result, message) => { writeOutputs({ result, message }); console.log(message); };
  const begun = coda(['call', KIND, id, 'update', INPUT, '--id', `update-machine:${input.updateId}`], 180_000);
  if (!begun.ok && begun.code === 'update_changed') return end('changed', begun.reason);
  if (!begun.ok && begun.effects === 'none') return end('failed', `${name} 没有更新：${explained(begun, { name })}`);
  const update = begun.ok && ['done', 'failed'].includes(begun.value.state) ? begun.value
    : await settled(() => coda(['call', KIND, id, 'updates', JSON.stringify({ updateId: input.updateId })], 180_000), { wait: WAIT[input.what] });
  const detail = told(update);
  if (update.state === 'done') return end('done', `${name} 的${what}已更新${update.version ? `到 ${shownVersion(update.version)}` : ''}${detail ? `\n${detail}` : ''}`);
  if (update.state === 'failed') return end('failed', `${name} 的${what}没有全部更新成功：\n${detail || '对方没有说明原因'}`);
  return end('unknown', `${name} 的${what}更新结果未知，不会自动重发：${detail || begun.reason || ''}\n请先查看那台机器现在的版本，再决定要不要重新发起。`);
}

if (process.argv[2] === 'check') await check();
else if (process.argv[2] === 'update') await update();
