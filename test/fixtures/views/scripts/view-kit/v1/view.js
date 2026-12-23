import { hooks } from './react.js';
import { Fragment } from './react-jsx-runtime.js';

function dom(node) {
  if (Array.isArray(node)) return node.flatMap(dom);
  if (node === null || node === undefined || node === false || node === '') return [];
  if (typeof node !== 'object') return [document.createTextNode(node)];
  const { type, props } = node;
  if (type === Fragment) return dom(props.children);
  if (typeof type === 'function') return dom(type(props));
  const element = document.createElement(type);
  for (const [name, value] of Object.entries(props)) {
    if (name === 'className') element.className = value;
    else if (name === 'onClick') element.onclick = value;
    else if (name !== 'children') element.setAttribute(name, value);
  }
  element.append(...dom(props.children));
  return [element];
}

export const records = kind => ({ kind });
export const call = (item, operation, input) => window.coda.call({ kind: item.kind, id: item.id }, operation, input);

export function definePage({ read, Page }) {
  const coda = window.coda, root = document.body.appendChild(document.createElement('main'));
  root.setAttribute('data-coda-page', '');
  const data = Object.fromEntries(Object.keys(read).map(name => [name, new Map()]));
  let offline = [], error = '';
  const render = hooks.render = () => {
    hooks.at = 0;
    const note = text => Object.assign(document.createElement('p'), { className: 'note', textContent: text });
    root.replaceChildren(note(coda.machine.name), ...offline.length ? [note('连不上，显示的是断线前的内容')] : [],
      ...error ? [note(`没读出来：${error}`)] : dom({ type: Page, props: { data: Object.fromEntries(Object.entries(data).map(([name, map]) => [name, [...map.values()]])) } }));
  };
  for (const [name, { kind }] of Object.entries(read)) {
    coda.watch(kind, ({ type, id, entry }) => {
      type === 'DELETED' ? data[name].delete(id) : data[name].set(id, entry);
      render();
    }).catch(failed => { error = failed.message; render(); });
  }
  coda.on('offline', ids => { offline = ids; render(); });
  render();
}
