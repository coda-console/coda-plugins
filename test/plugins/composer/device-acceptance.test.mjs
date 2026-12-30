import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { readWorkflow } from '@coda-console/protocol/workflow';
import { evaluate } from 'feelin';

for (const name of ['develop', 'deliver']) {
  test(`${name}：设备占用限定在安装与验收段，退出后再分流`, async () => {
    const xml = readFileSync(new URL(`../../../plugins/composer/.coda/workflows/${name}.bpmn`, import.meta.url), 'utf8');
    const { root, problem } = await readWorkflow(xml, name);
    assert.ok(!problem, problem);
    const process = root.rootElements.find(e => e.$type === 'bpmn:Process');
    const segment = process.flowElements.find(e => e.id === 'acceptance');
    const elements = [...process.flowElements, ...segment.flowElements];
    const nodes = Object.fromEntries(elements.map(e => [e.id, e]));
    const values = node => node.extensionElements?.values ?? [];
    const route = (id, context = {}) => {
      const node = nodes[id];
      const flows = elements.filter(e => e.sourceRef === node);
      return (flows.find(e => e.conditionExpression && evaluate(e.conditionExpression.body.slice(1), context).value)
        ?? node.default ?? flows[0]).targetRef.id;
    };
    const device = values(process).find(v => v.name === 'device');
    assert.equal(device.type, 'string');
    assert.equal(device.default, '');
    assert.ok(!device.required);
    const params = Object.fromEntries(values(nodes['device-lock']).map(v => [v.name, v.value]));
    assert.deepEqual(params, name === 'develop' ? { group: '=device-resolve.group', capacity: '1', borrow: 'no' } : { group: '=device-resolve.group', capacity: '1' });
    assert.equal(nodes['device-lock'].action, 'hold-group');
    assert.equal(nodes['device-lock'].status, '等验收设备 {{inputs.device}}');
    assert.equal(process.concurrency, undefined);
    // 只有监督开发能另占一个组（hold）：先占它再占设备（先组后设备），没有就直接去安装；需求交付直接占设备。
    assert.equal(route('acceptance-start'), name === 'develop' ? 'hold-choice' : 'device-lock-choice');
    for (const devices of [false, true]) for (const device of ['', 'duo-testbed']) {
      assert.equal(route('device-lock-choice', { inputs: { devices, device } }),
        devices && device ? 'device-resolve' : 'preview');
    }
    assert.equal(nodes['device-resolve'].calledElement, 'resolve-testbed');
    assert.equal(route('device-resolve'), name === 'develop' ? 'device-group-choice' : 'device-lock');
    assert.equal(route('device-lock'), 'preview');
    for (const id of ['preview', 'preview-result', 'device', 'device-result', 'device-lock']) {
      assert.ok(segment.flowElements.includes(nodes[id]));
      assert.equal(elements.filter(e => e.id === id).length, 1);
    }
    if (name === 'develop') {
      for (const [devices, delivery] of [[false, ''], [true, 'owner']]) {
        assert.equal(route('acceptance-choice', { inputs: { devices, delivery } }), 'premerge');
      }
      assert.equal(route('acceptance-choice', { inputs: { devices: true, delivery: '' } }), 'acceptance');
    } else {
      for (const [gate, id] of [['after-register', 'register'], ['hook-gate', 'hook-next']]) {
        assert.equal(route(gate, { [id]: { route: 'sign', instance: '' } }), 'sign-next');
        assert.equal(route(gate, { [id]: { route: 'acceptance', instance: '' } }), 'acceptance-heads');
      }
    }
    assert.equal(route('after-preview', { 'preview-result': { route: 'prepare' } }), 'acceptance-prepare');
    assert.doesNotMatch(xml, /preview-lane-|lane-enter|device-lane|space\.join|machine\.open|lane-(?:next|done|error|reclaim)/);
    assert.match(nodes.preview.documentation[0].text, /不再支持 lane 字段.*退回本卡/);
    assert.equal(route('device-card'), 'device');
    assert.equal(nodes.device.assignee, 'user');
    assert.deepEqual(values(nodes.device).filter(v => v.$type === 'coda:Fields').map(v => v.value), ['="[]"']);
    assert.equal(route('acceptance-reset'), 'after-reset');
    assert.equal(route('acceptance-cleanup'), 'after-cleanup');
    for (const id of ['acceptance-reset', 'acceptance-cleanup']) {
      assert.match(nodes[id].script, /acceptance-cleanup$/);
      assert.equal(nodes[id].checkout, 'false');
    }
    const exits = name === 'develop' ? { abandon: 'abandoned-flows', progress: 'resume', merged: 'merged-choice' }
      : { stop: 'stopped', collect: 'context', done: 'summary' };
    for (const [action, next] of Object.entries(exits)) {
      assert.equal(route('after-cleanup', { 'acceptance-cleanup': { route: action } }), next);
    }
    if (name === 'develop') {
      for (const [id, resume] of [['done', 'merged'], ['done-none', 'merged'], ['abandoned', 'abandon']]) {
        const expression = values(nodes[id]).find(v => v.name === 'cleanup').value.slice(1);
        const summary = context => evaluate(expression, context).value;
        assert.equal(summary({}), '', '没有执行过回收');
        assert.equal(summary({ 'acceptance-cleanup': { route: 'progress', summary: '上一轮' } }), '', '不沿用此前退回的提示');
        assert.equal(summary({ 'acceptance-cleanup': { route: resume, summary: '待卸载' } }), '待卸载');
      }
    }
    assert.equal(route('acceptance-prepare'), 'acceptance-up');
    assert.equal(route('acceptance-up'), 'device-card');
    for (const id of ['acceptance-prepare', 'acceptance-up', 'acceptance-failed', 'acceptance-reset']) {
      assert.ok(segment.flowElements.includes(nodes[id]), id);
      assert.equal(nodes[id].checkout, 'false');
      assert.match(nodes[id].script, /CODA_PLUGIN_PATH/);
    }
    for (const id of ['acceptance-prepare', 'acceptance-up']) {
      const boundary = elements.find(e => e.attachedToRef === nodes[id]);
      assert.equal(boundary.eventDefinitions[0].$type, 'bpmn:ErrorEventDefinition');
      assert.equal(route(boundary.id), 'acceptance-failed');
    }
    assert.equal(route('acceptance-failed'), 'acceptance-return');
    const cancel = nodes['cancel-cleanup'];
    assert.equal(cancel.triggeredByEvent, true);
    const start = cancel.flowElements.find(e => e.$type === 'bpmn:StartEvent');
    assert.equal(start.eventDefinitions[0].messageRef.name, 'workflow.cancel');
    const cleanup = cancel.flowElements.find(e => e.sourceRef === start).targetRef;
    assert.equal(cleanup.checkout, 'false');
    assert.match(cleanup.script, /acceptance-cancel$/);
    // 所有跨段出口均先到段内结束事件；由引擎在段结束、取消收尾后释放 hold-group。
    for (const flow of segment.flowElements.filter(e => e.$type === 'bpmn:SequenceFlow')) {
      assert.ok(segment.flowElements.includes(flow.sourceRef));
      assert.ok(segment.flowElements.includes(flow.targetRef));
    }
    assert.ok(!elements.some(e => e.attachedToRef === segment), '取消没有被边界事件改道留在段内');
    assert.equal(route('preview'), 'preview-result');
    assert.equal(route('preview-result'), 'after-preview');
    assert.equal(route('device'), 'device-result');
    assert.equal(route('device-result'), 'after-device');
    const back = name === 'develop' ? 'progress' : 'collect';
    for (const [gateway, result, outcomes] of [
      ['after-preview', 'preview-result', { preview: 'preview', [back]: 'acceptance-return', device: 'device-card', cleanup: 'acceptance-reset' }],
      ['after-device', 'device-result', { next: 'device-card', [back]: 'acceptance-return', cleanup: 'acceptance-reset', passed: 'acceptance-passed' }],
      ['after-reset', 'acceptance-reset', { [back]: 'acceptance-return', device: 'device-card' }],
    ]) for (const [value, expected] of Object.entries(outcomes)) {
      assert.equal(route(gateway, { [result]: { route: value } }), expected);
    }
    for (const outcome of ['return', 'passed']) {
      const end = nodes[`acceptance-${outcome}`];
      assert.equal(end.$type, 'bpmn:EndEvent');
      // 监督开发的验收段通过时还交出 unverified（0 端实测），自动合并据它改出批准卡。
      assert.deepEqual(values(end).map(v => [v.name, v.value]), [['route', outcome], ...name === 'develop' && outcome === 'passed' ? [['unverified', '=device-result.unverified']] : []]);
      assert.equal(route('acceptance-route', { acceptance: { route: outcome } }),
        outcome === 'return' ? (name === 'develop' ? 'resume' : 'context') : (name === 'develop' ? 'tell-device' : 'sign-next'));
    }
    assert.equal(route('acceptance'), 'acceptance-route');
    const entry = name === 'develop' ? 'acceptance-needed' : 'acceptance-heads-enter';
    assert.equal(nodes[entry].targetRef, segment, '每轮重新进入段并走占用网关');
    for (const device of ['', 'duo-testbed']) {
      const context = { inputs: { device } };
      const instructions = nodes.preview.documentation[0].text;
      const expression = [...instructions.matchAll(/{{(.*?)}}/g)].find(m => m[1].includes('ios-preview-install'))[1];
      const rendered = evaluate(expression, context).value;
      // 填了设备时才出现的提醒：依赖 inputs.device、且不是上面已单独验证的安装指令的模板；只断言填了设备时渲染非空、留空时为空串，不绑定具体文案。
      const templates = [...instructions.matchAll(/{{(.*?)}}/g)].map(m => m[1]);
      const reminders = templates.filter(t => t.includes('inputs.device') && t !== expression);
      assert.equal(reminders.length, name === 'develop' ? 1 : 0);
      if (name === 'develop') {
        const queuedText = evaluate(reminders[0], context).value;
        assert.ok(device ? queuedText : queuedText === '');
      }
      assert.equal(rendered, device ? '发起 ios-preview-install 时还要传 device="duo-testbed"。安装运行会借本段占着的设备，不另排队。' : '');
      const acceptance = nodes.device.documentation[0].text;
      const note = [...acceptance.matchAll(/{{(.*?)}}/g)].find(m => m[1].includes('inputs.device'))[1];
      assert.equal(evaluate(note, context).value, device ? '验收期间设备 duo-testbed 一直被本段占着。' : '');
    }
  });
}

test('develop：填了「验收时占用」时，安装与验收段先占这个组再占设备，不填不占', async () => {
  const xml = readFileSync(new URL('../../../plugins/composer/.coda/workflows/develop.bpmn', import.meta.url), 'utf8');
  const { root, problem } = await readWorkflow(xml, 'develop');
  assert.ok(!problem, problem);
  const process = root.rootElements.find(e => e.$type === 'bpmn:Process');
  const segment = process.flowElements.find(e => e.id === 'acceptance');
  const elements = [...process.flowElements, ...segment.flowElements];
  const nodes = Object.fromEntries(elements.map(e => [e.id, e]));
  const values = node => node.extensionElements?.values ?? [];
  const route = (id, context = {}) => {
    const flows = elements.filter(e => e.sourceRef === nodes[id]);
    return (flows.find(e => e.conditionExpression && evaluate(e.conditionExpression.body.slice(1), context).value)
      ?? nodes[id].default ?? flows[0]).targetRef.id;
  };
  const hold = values(process).find(v => v.name === 'hold');
  assert.deepEqual([hold.type, hold.label, hold.default, hold.required], ['string', '验收时占用', '', undefined]);
  for (const id of ['hold-choice', 'hold-lock']) assert.ok(segment.flowElements.includes(nodes[id]), `${id} 在段内，离开段就放开`);
  assert.equal(route('acceptance-start'), 'hold-choice');
  assert.equal(route('hold-choice', { inputs: { hold: '' } }), 'device-lock-choice');
  assert.equal(route('hold-choice', { inputs: { hold: 'preview-backend' } }), 'hold-lock');
  assert.equal(nodes['hold-lock'].action, 'hold-group');
  assert.deepEqual(Object.fromEntries(values(nodes['hold-lock']).map(v => [v.name, v.value])), { group: '=inputs.hold', capacity: '1', borrow: 'no' });
  assert.equal(nodes['hold-lock'].status, '等 {{inputs.hold}}');
  assert.equal(route('hold-lock'), 'device-lock-choice');
  // 四种组合各自经过的占用步骤：只填组、只填设备、两者都填、都不填；有组时组一定在设备之前。
  const walk = (inputs, group = 'testbed-duo') => {
    const visited = [];
    const context = { inputs, 'device-resolve': { group } };
    for (let id = 'acceptance-start'; id !== 'preview'; id = route(id, context)) {
      assert.ok(!visited.includes(id), `验收段路径成环：${[...visited, id].join(' → ')}`);
      visited.push(id);
    }
    return visited;
  };
  const path = (inputs, group) => walk(inputs, group).filter(id => ['hold-lock', 'device-lock'].includes(id));
  assert.deepEqual(path({ devices: true, hold: 'preview-backend', device: '' }), ['hold-lock']);
  assert.deepEqual(path({ devices: true, hold: '', device: 'duo-testbed' }), ['device-lock']);
  assert.deepEqual(path({ devices: true, hold: 'preview-backend', device: 'duo-testbed' }), ['hold-lock', 'device-lock']);
  assert.deepEqual(path({ devices: true, hold: '', device: '' }), []);
  // hold 正好是设备解析出的组（含首尾空白的写法）：本段已占着它，不再占第二次，也不经过 device-lock。
  for (const hold of ['testbed-duo', '  testbed-duo\n']) {
    assert.deepEqual(walk({ devices: true, hold, device: 'duo-testbed' }),
      ['acceptance-start', 'hold-choice', 'hold-lock', 'device-lock-choice', 'device-resolve', 'device-group-choice']);
    assert.equal(route('device-group-choice', { inputs: { hold }, 'device-resolve': { group: 'testbed-duo' } }), 'preview');
  }
  assert.equal(route('device-group-choice', { inputs: { hold: 'other-group' }, 'device-resolve': { group: 'testbed-duo' } }), 'device-lock');
  assert.equal(route('device-group-choice', { inputs: { hold: '' }, 'device-resolve': { group: 'testbed-duo' } }), 'device-lock');
  // 设备组解析成空串、hold 也留空：不能当作已占着，仍要经过 device-lock。
  assert.deepEqual(path({ devices: true, hold: '', device: 'duo-testbed' }, ''), ['device-lock']);
  for (const [id, text] of [['preview', '本段还占着组 preview-backend：你在这张任务里发起、要用这个组的运行借用它，不另排队；别的要用这个组的运行，按这个组的名额排队。'],
    ['device', '验收期间组 preview-backend 也一直被本段占着。']]) {
    const doc = nodes[id].documentation[0].text;
    const expression = [...doc.matchAll(/{{(.*?)}}/g)].find(m => m[1].includes('inputs.hold'))[1];
    assert.equal(evaluate(expression, { inputs: { hold: 'preview-backend' } }).value, text, id);
    assert.equal(evaluate(expression, { inputs: { hold: '' } }).value, '', id);
  }
  // composer 不知道项目的组名和流程名。
  assert.doesNotMatch(xml, /preview-backend|backend-preview-deploy/);
});
