// 意图的模型（scripts/intent.mjs）：条目怎么读、怎么改、多仓怎么合、清单怎么写。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addChanges, adoptChanges, allFine, checklistText, combine, credentialProblems, groupedText, intentText, missingItems, readChanges, readItems, rebase, reword, staleItems } from '../../../plugins/canon/scripts/intent.mjs';
import { sha } from './engine.mjs';

const texts = (text, fallback) => readItems(text, fallback).map(({ text }) => text);
const items = ['甲', '乙', '丙'].map((text, i) => ({ id: i + 1, text })), answer = (id, text, result = 'done', over = {}) => ({ id, text, result, ran: '跑了', saw: '看到了', at: sha('a'), screenshots: [], ...over });

test('读条目：段标题三种写法、编号几种写法都认，后面的行归上一条，编号按先后重排', () => {
  const body = '\n1. 开工卡只写三段\n2、打开就是全文\n   不用点展开\n5) 逐条给结论\n   - 附上跑了什么\n', want = ['开工卡只写三段', '打开就是全文\n不用点展开', '逐条给结论\n- 附上跑了什么'];
  for (const [open, close] of [['## 做成什么样', '## 不做、不动'], ['**做成什么样**', '**不做、不动**'], ['**做成什么样：**', '**不做、不动**：composer 不动'], ['做成什么样', '不做、不动'], ['做成什么样：', '不做、不动：composer 不动'], ['### **做成什么样**', '### 别的'], ['## 做成什么样', '# 附录']])
    assert.deepEqual(texts(`**为什么**：\n1. 这里的编号不算\n\n${open}\n${body}\n${close}\n1. 这里的也不算`), want, open);
  assert.deepEqual(readItems(`做成什么样${body}`).map(({ id }) => id), [1, 2, 3]);
  assert.deepEqual(texts('做成什么样\n- 列表有五种\n  含停产的\n- 首页能切换'), ['列表有五种\n含停产的', '首页能切换']);
  assert.deepEqual(texts('## 做成什么样\n### 手机\n1. 甲\n### 电脑\n2. 乙\n## 不做不动\n3. 丙').length, 2, '更低一级的标题不结束这一段');
  assert.deepEqual(texts('做成什么样\n1. 升到\n3.5 版\n2. 示例写成\n```\n1. 这是示例\n# 也是示例\n```\n3. 完'), ['升到\n3.5 版', '示例写成\n```\n1. 这是示例\n# 也是示例\n```', '完'], '小数与代码块里的不是编号');
});

test('读条目：没有这一段、段里没有条目就整段算一条，空的用需求名；永远至少一条', () => {
  assert.deepEqual(texts('五种型号都要支持\n旧数据保留'), ['五种型号都要支持\n旧数据保留']);
  assert.deepEqual(texts('1. 没写段名\n2. 就不拆'), ['1. 没写段名\n2. 就不拆']);
  assert.deepEqual(texts('做成什么样\n都能用\n\n不做不动\n后端'), ['做成什么样\n都能用\n\n不做不动\n后端']);
  assert.deepEqual([texts('  \n', '支持五种型号'), texts(undefined, '标题')], [['支持五种型号'], ['标题']]);
});

test('改条目：读不通的逐条写明原因；同意后记下最初的说法，改回去就不算改过', () => {
  assert.deepEqual(readChanges('第 2 条改成：乙二\n- 第3条改成: 丙二\n放不下', items), { changes: [{ id: 2, from: '乙', text: '乙二' }, { id: 3, from: '丙', text: '丙二' }], reason: '放不下', problem: '' });
  for (const [note, why] of [['第 9 条改成：x', /没有第 9 条，一共 3 条/], ['第 1 条改成：', /第 1 条改成的内容是空的/], ['第 1 条改成：甲', /第 1 条改得和原来一样/], ['第 1 条改成：x\n第 1 条改成：y', /第 1 条写了两次/], ['想放宽一点', /没有「第 N 条改成：…」/], ['', /没有「第 N 条改成：…」/]]) assert.match(readChanges(note, items).problem, why, note);
  const once = reword(items, [{ id: 2, text: '乙二' }]), twice = reword(once, [{ id: 2, text: '乙三' }]);
  assert.deepEqual([once[1], twice[1], reword(twice, [{ id: 2, text: '乙' }])[1]], [{ id: 2, text: '乙二', was: '乙' }, { id: 2, text: '乙三', was: '乙' }, { id: 2, text: '乙' }]);
  assert.match(intentText({ text: '整单', items: twice }), /^整单\n\n机主后来改过的条目，以这里为准：\n- 第 2 条：乙三（原来是「乙」）$/);
  // 说法一变，以前的结论就过时。
  const results = [answer(1, '甲'), answer(2, '乙', 'missing')];
  assert.deepEqual([staleItems({ items }, results).map(({ id }) => id), staleItems({ items: once }, results).map(({ id }) => id), missingItems({ items }, results).map(({ id }) => id), missingItems({ items: once }, results)], [[3], [2, 3], [2], []]);
  assert.equal(allFine({ items: items.slice(0, 1) }, results), true);
});

test('成员改过的条目：接着交付此刻的说法重算，登记时带进交付；对不上的写明', () => {
  const first = [{ id: 2, from: '乙', text: '乙二' }], second = addChanges(first, [{ id: 2, from: '乙二', text: '乙三' }]);
  assert.deepEqual([second, addChanges(second, [{ id: 2, from: '乙三', text: '乙' }])], [[{ id: 2, from: '乙', text: '乙三' }], []]);
  assert.deepEqual(rebase(items, second), { items: reword(items, second), reworded: second });
  const moved = reword(items, [{ id: 2, text: '机主在交付里定的' }]);
  assert.deepEqual(rebase(moved, second), { items: moved, reworded: [] }, '交付里也改过的以交付为准');
  assert.deepEqual(adoptChanges(items, [{ name: 'a', reworded: first }, { name: 'b', reworded: first }]), { items: reword(items, first), problem: '' });
  assert.deepEqual(adoptChanges(reword(items, first), [{ name: 'a', reworded: first }]).problem, '', '已经带进来过的再登记一次');
  assert.match(adoptChanges(items, [{ name: 'a', reworded: first }, { name: 'b', reworded: second }]).problem, /第 2 条在两个成员里改得不一样：a 是「乙二」，b 是「乙三」/);
  assert.match(adoptChanges(moved, [{ name: 'a', reworded: first }]).problem, /a 把第 2 条改成了「乙二」，交付里它现在是「机主在交付里定的」/);
});

test('多仓合并：取最差的；不在范围的不计；说法过时的按没验到；没人做的看后面还有没有棒次', () => {
  const one = [{ id: 1, text: '甲', was: '旧的' }], of = (...members) => combine({ items: one }, members.map((results, i) => ({ name: 'ab'[i], results })), false)[0];
  const [ok, bad, doubt, away] = ['done', 'missing', 'unverified', 'elsewhere'].map(result => answer(1, '甲', result));
  for (const [members, result] of [[[[ok], [bad]], 'missing'], [[[doubt], [bad]], 'missing'], [[[ok], [doubt]], 'unverified'], [[[away], [ok]], 'done'], [[[ok], []], 'unverified'], [[[ok], [answer(1, '旧的')]], 'unverified'], [[[ok], [answer(1, '旧的', 'elsewhere')]], 'done'], [[[away], [away]], 'missing'], [[[away], [answer(1, '旧的', 'elsewhere')]], 'unverified'], [[], 'missing']]) assert.equal(of(...members).result, result, JSON.stringify(members));
  assert.equal(of([ok], [answer(1, '旧的')]).said[1].saw, '核验的是改之前的说法');
  assert.equal(combine({ items: one }, [{ name: 'a', results: [away] }], true)[0].result, 'elsewhere');
});

test('清单：第一行说几条做到，按编号排，不是做到的写原因；PR 正文不列不归这个仓的', () => {
  const rows = combine({ items: [items[0], { ...items[1], was: '乙旧' }, items[2]] }, [{ name: '', results: [answer(1, '甲'), answer(2, '乙', 'unverified', { saw: '差真机\n看一眼' }), answer(3, '丙', 'elsewhere', { saw: '归别的仓' })] }], true);
  assert.equal(groupedText(rows.slice(1)), '第 2 条没验到，第 3 条不在这次范围');
  const card = checklistText({ confirmed: true }, rows), body = checklistText({ confirmed: true }, rows, { pr: true });
  assert.ok(card.startsWith('3 条里 1 条做到，第 2 条没验到，第 3 条不在这次范围。\n\n### 做成什么样\n1. **做到**：甲\n2. **没验到**（你改过，原来是「乙旧」）：乙\n   - 差真机 看一眼\n3. **不在这次范围**：丙\n   - 归别的仓\n\n<details>'), card);
  assert.ok(body.startsWith('2 条里 1 条做到，第 2 条没验到。'), body);
  assert.doesNotMatch(body, /丙|归别的仓/);
  const many = checklistText({ confirmed: true }, combine({ items: items.slice(0, 2) }, [{ name: 'app', results: [answer(1, '甲'), answer(2, '乙', 'elsewhere', { saw: '归 web' })] }, { name: 'web', results: [answer(1, '甲', 'elsewhere', { saw: '归 app' }), answer(2, '乙', 'elsewhere', { saw: '归 app' })] }], false));
  assert.doesNotMatch(many, /web：不在这次范围.*归 app[\s\S]*\*\*第 2 条\*\*/, '有仓做了的那一条，不列说它不在范围的仓');
  assert.match(many, /\*\*第 2 条\*\*\n  - app：不在这次范围.*归 web.*\n  - web：不在这次范围.*归 app/, '没有仓做的那一条，各仓怎么说的都列出来');
  assert.match(checklistText({ confirmed: false }, rows), /^这份意图是 Agent 写的，你还没确认过。批准合并就算你同意它。\n\n3 条里/);
  assert.match(checklistText({ confirmed: true }, combine({ items }, [{ name: '', results: items.map(({ id, text }) => answer(id, text)) }], false)), /^3 条都做到了。/);
  assert.match(checklistText({ confirmed: true }, combine({ items: items.slice(0, 1) }, [{ name: '', results: [answer(1, '甲', 'missing', { saw: '</details> 注入' })] }], false)), /^(?:(?!<\/details> 注入)[\s\S])*$/, '核验者写的标签不能提前结束折叠块');
});

test('凭据里的条目与结论：缺一条、多一条、读不懂都说出是哪一项', () => {
  const good = { items, results: items.map(({ id, text }) => answer(id, text)), reworded: [] };
  assert.deepEqual(credentialProblems(good), []);
  assert.deepEqual(credentialProblems({ ...good, results: [answer(1, '旧说法'), ...good.results.slice(1)] }), [], '说法过时的照收，合并时按没验到算');
  for (const [over, bad] of [[{ items: undefined }, ['items']], [{ items: [{ id: 1, text: ' ' }] }, ['items']], [{ results: good.results.slice(1) }, ['results']], [{ results: [...good.results.slice(1), answer(3, '丙')] }, ['results']], [{ results: [answer(1, '甲', 'done', { at: 'x' }), ...good.results.slice(1)] }, ['results']], [{ reworded: undefined }, ['reworded']]]) assert.deepEqual(credentialProblems({ ...good, ...over }), bad, JSON.stringify(over));
});
