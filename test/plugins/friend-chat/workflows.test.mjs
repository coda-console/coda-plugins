// 代发能力的流程图：文件在清单声明里、随包发布，分支与终态符合要求（脚本本身见 steps.test.mjs）。
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { readWorkflow } from '@coda-console/protocol/workflow';
import { evaluate } from 'feelin';
import { manifest } from '../command.mjs';
import { pluginDir } from '../plugin.mjs';

// 宿主 bpmn-runs.mjs 的 typed()：步骤输出里的 "true" / "false" 进表达式时是布尔值，其余仍是字符串。
const typed = outputs => Object.fromEntries(Object.entries(outputs).map(([key, value]) => [key, value === 'true' ? true : value === 'false' ? false : value]));

const load = async name => {
  const { root, problem } = await readWorkflow(readFileSync(`${pluginDir('friend-chat')}/.coda/capabilities/${name}.bpmn`, 'utf8'), name);
  assert.ok(!problem, problem);
  const process = root.rootElements.find(element => element.$type === 'bpmn:Process');
  const node = id => process.flowElements.find(element => element.id === id);
  // 排他网关在给定变量下走哪条：第一条条件为真的，否则默认流。
  const next = (id, scope) => {
    const gateway = node(id);
    const flows = process.flowElements.filter(element => element.sourceRef === gateway);
    return (flows.find(flow => flow.conditionExpression && evaluate(flow.conditionExpression.body.trim().slice(1), scope).value === true) ?? gateway.default).targetRef.id;
  };
  const values = element => element.extensionElements?.values ?? [];
  return { process, node, next, values };
};

test('清单声明两项能力，包里带上 .coda 与 scripts，流程文件与脚本都在', () => {
  const { contributes, files } = manifest('friend-chat');
  assert.deepEqual(contributes.capabilities, ['friend-chat-list', 'friend-chat-send']);
  assert.match(contributes.instructions, /friend-chat-list.*friend-chat-send/);
  for (const name of ['.coda', 'scripts', 'lib', 'main.mjs']) assert.ok(files.includes(name), name);
  for (const path of ['.coda/capabilities/friend-chat-list.bpmn', '.coda/capabilities/friend-chat-send.bpmn', 'scripts/list-sessions.mjs', 'scripts/send-preflight.mjs',
    'scripts/send-grant.mjs', 'scripts/send-execute.mjs']) assert.ok(existsSync(`${pluginDir('friend-chat')}/${path}`), path);
});

test('两项能力都内联返回，每个脚本步骤都不检出（空目录里也能跑），只调插件自己的脚本', async () => {
  for (const name of ['friend-chat-list', 'friend-chat-send']) {
    const { process } = await load(name);
    assert.equal(process.inline, true, name);
    const scripts = process.flowElements.filter(element => element.$type === 'bpmn:ScriptTask');
    assert.ok(scripts.length > 0);
    for (const task of scripts) {
      assert.equal(String(task.checkout), 'false', `${name}/${task.id}`);
      assert.match(task.script, /^node "\$CODA_PLUGIN_PATH\/scripts\/[a-z-]+\.mjs"$/);
    }
  }
  const { process, values } = await load('friend-chat-list');
  assert.deepEqual(values(process).map(value => [value.name, value.default]), [['query', '']]);
});

test('预检不通过直接 failed，已授权直接发，其余弹确认卡；发送和取消都不引用没走过的步骤', async () => {
  const { node, next, values } = await load('friend-chat-send');
  // 预检脚本的输出照宿主转成布尔值后再求值。
  const gate = (ok, allowed) => next('gate', { preflight: typed({ ok, allowed }) });
  assert.equal(gate('false', 'false'), 'failed');
  assert.equal(gate('false', 'true'), 'failed');
  assert.equal(gate('true', 'true'), 'send');
  assert.equal(gate('true', 'false'), 'ask');
  assert.equal(gate('', ''), 'failed', '输出缺失也不放行');
  assert.equal(node('gate').default.targetRef.id, 'failed');
  const ends = Object.fromEntries(['done', 'failed', 'cancelled'].map(id => [id, Object.fromEntries(values(node(id)).map(value => [value.name, value.value]))]));
  assert.deepEqual([ends.failed.result, ends.failed.effects], ['failed', 'none']);
  assert.deepEqual([ends.cancelled.result, ends.cancelled.effects], ['cancelled', 'none']);
  assert.deepEqual(Object.keys(ends.done).sort(), ['cursor', 'effects', 'machine', 'message', 'messageId', 'reason', 'recordId', 'result', 'title']);
  // 预检固化发起会话，授权与发送都带着它核对当前会话。
  const outputNames = values(node('preflight')).filter(value => value.$type === 'coda:Output').map(value => value.name);
  assert.ok(outputNames.includes('threadId'));
  for (const id of ['grant', 'send']) assert.ok(values(node(id)).some(value => value.$type === 'coda:Env' && value.name === 'EXPECTED_THREAD_ID' && value.value === '=preflight.threadId'), id);
  for (const id of ['grant', 'send']) assert.ok(values(node(id)).some(value => value.$type === 'coda:Env' && value.name === 'RECIPIENT_IDS' && value.value === '=preflight.recipientIds'), id);
  // 发送与预检之后直达的步骤只读 preflight、inputs，不读 ask。
  for (const id of ['send']) assert.ok(!values(node(id)).some(value => String(value.value).includes('ask.')));
  assert.ok(!values(node('failed')).some(value => String(value.value).includes('ask.')));
});

test('确认卡：收件人与正文逐字展示，发送带默认不勾的免确认选项，取消可附理由；只有勾了才记授权，取消绝不记授权也不发', async () => {
  const { process, node, next, values } = await load('friend-chat-send');
  const ask = node('ask');
  assert.equal(ask.assignee, 'user');
  const fields = values(ask).filter(value => value.$type === 'coda:Field');
  const message = fields.find(field => field.id === 'message');
  assert.deepEqual([message.type, message.text], ['code', '=inputs.text']);
  const recipients = fields.find(field => field.id === 'recipients');
  assert.deepEqual([recipients.type, recipients.text], ['code', '=preflight.recipients']);
  assert.deepEqual(fields.find(field => field.id === 'note').required, false);
  const choices = values(ask).filter(value => value.$type === 'coda:Choice');
  const send = choices.find(choice => choice.id === 'send'), cancel = choices.find(choice => choice.id === 'cancel');
  assert.equal(send.primary, true);
  assert.deepEqual(send.options.map(option => [option.id, option.default]), [['remember', undefined]], '默认不勾');
  assert.equal(cancel.fields, 'note');
  // 标题是别人起的，只放在行内代码里（预检已去掉换行与反引号，见 steps.test.mjs）。
  assert.match(send.options[0].detail, /成员变了会重新确认/);
  assert.match(ask.documentation[0].text, /^对话：`\{\{preflight\.title\}\}`\n[\s\S]*preflight\.senderName[\s\S]*preflight\.machine/);

  const choose = (choice, remember) => next('choice', { ask: typed({ choice, options: remember === undefined ? {} : { remember } }) });
  assert.equal(choose('send', true), 'grant');
  assert.equal(choose('send', false), 'send');
  assert.equal(choose('send'), 'send');
  assert.equal(choose('cancel', true), 'cancelled', '取消时就算勾了也不记授权');
  assert.equal(choose('cancel'), 'cancelled');
  assert.equal(choose(undefined), 'cancelled', '没有明确选发送，走默认的取消');
  // 记授权后才发。
  const after = id => process.flowElements.find(element => element.sourceRef === node(id)).targetRef.id;
  assert.equal(after('grant'), 'send');
  assert.equal(after('send'), 'done');
});

test('所有分支条件都不把布尔或数字输出拿去和字符串比较，输入都经 PAYLOAD 的 FEEL 对象传入', async () => {
  for (const name of ['friend-chat-list', 'friend-chat-send']) {
    const { process, values } = await load(name);
    const conditions = process.flowElements.filter(element => element.conditionExpression).map(flow => flow.conditionExpression.body);
    for (const body of conditions) assert.doesNotMatch(body, /"(true|false)"|"\d+"/, `${name}：${body}`);
    for (const task of process.flowElements.filter(element => element.$type === 'bpmn:ScriptTask'))
      assert.ok(!values(task).some(value => value.$type === 'coda:Env' && /^=inputs\./.test(value.value)), `${name}/${task.id} 不直接把输入放进环境变量`);
  }
});
