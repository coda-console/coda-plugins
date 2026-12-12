import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// 弹层的留白只能扣一次：宽屏 .scrim 用 padding 留边（border-box，百分比是 padding 内的内容盒），
// 子级 .dialog 的 max-height 再 calc(100% - …) 就会把上下留白白白扣两遍（20px 的 padding 加 40px 的扣减，弹层少 80px）。
const css = readFileSync(new URL('../../../plugins/friends/view/style.css', import.meta.url), 'utf8');
const rules = text => [...text.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(m => ({ selector: m[1].trim(), body: m[2] }));
const wide = css.slice(css.indexOf('@media (min-width: 680px)'));
const rule = (text, selector) => rules(text).filter(r => r.selector === selector);
const declared = (text, selector, prop) => rule(text, selector).map(r => new RegExp(`(?:^|[;\\s])${prop}\\s*:\\s*([^;]+)`).exec(r.body)?.[1].trim()).filter(Boolean).at(-1);

test('宽屏：.scrim 有 padding 时，.dialog 不再用 calc 扣一次留白', () => {
  assert.ok(wide.startsWith('@media (min-width: 680px)'), '找不到宽屏分支');
  assert.match(declared(wide, '.scrim', 'padding') ?? '', /^\d+px$/, '宽屏 .scrim 用 padding 留边');
  assert.equal(declared(wide, '.dialog', 'max-height'), '100%');
});

test('窄屏：抽屉的顶部留白只扣一次，.scrim 自己没有 padding', () => {
  const narrow = css.slice(0, css.indexOf('@media (min-width: 680px)'));
  assert.equal(declared(narrow, '.scrim', 'padding'), undefined);
  assert.equal(declared(narrow, '.dialog', 'max-height'), 'calc(100% - 24px)');
});

test('弹层正文是可收缩的滚动区，底部安全区仍在', () => {
  const narrow = css.slice(0, css.indexOf('@media (min-width: 680px)'));
  assert.equal(declared(narrow, '.dlg-body', 'min-height'), '0');
  assert.equal(declared(narrow, '.dlg-body', 'overflow-y'), 'auto');
  assert.match(declared(narrow, '.dlg-body:last-child', 'padding-bottom'), /env\(safe-area-inset-bottom/);
});

// 注释不算选择器的一部分：下面两条按去掉注释的样式表核对。
const bare = css.replace(/\/\*[\s\S]*?\*\//g, '');

test('表单底部的确认区固定在弹层底部（不随正文滚走），留底部安全区；页面留顶部安全区', () => {
  const narrow = bare.slice(0, bare.indexOf('@media (min-width: 680px)'));
  assert.equal(declared(narrow, '.dlg-foot', 'flex'), 'none', '确认区不参与正文的伸缩与滚动');
  assert.match(declared(narrow, '.dlg-foot', 'padding') ?? '', /env\(safe-area-inset-bottom/);
  assert.match(declared(narrow, '.page', 'padding') ?? '', /env\(safe-area-inset-top/);
  assert.equal(declared(narrow, '.page', 'overflow-x'), 'hidden', '窄屏不横向溢出');
});

test('窄屏：资源选项里同名持有机的「持有机 名字 · 短尾号」单独一行，不收缩、可换行，不被单行省略裁掉', () => {
  const narrow = bare.slice(0, bare.indexOf('@media (min-width: 680px)'));
  assert.equal(declared(narrow, '.pick .holder', 'flex'), 'none');
  assert.equal(declared(narrow, '.pick .holder', 'white-space'), 'normal');
  assert.equal(declared(narrow, '.pick .holder', 'overflow-wrap'), 'anywhere');
  assert.equal(declared(bare, '.pick .holder', 'text-overflow'), undefined, 'never ellipsized');
});

test('窄屏触控：按钮、分段、选择项与行尾菜单的热区不小于 44px', () => {
  const narrow = bare.slice(0, bare.indexOf('@media (min-width: 680px)'));
  const rule = rules(narrow).find(r => r.selector.startsWith('.btn, .pill, .segs button, .pick, .kebab'));
  assert.ok(rule && /min-height\s*:\s*44px/.test(rule.body));
  assert.equal(declared(narrow, '.kebab, .kebab-slot', 'width'), '44px');
});
