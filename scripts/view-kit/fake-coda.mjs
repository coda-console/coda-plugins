// 假的 window.coda（试行）：页面库用得到的那部分，行为照 App 的桥，数据由调用方给。浏览器与 Node 都能用。
//   const { coda, control } = createFakeCoda(data, { platform: 'mac', theme: 'light' })
// composer：旁边有没有能写的输入框；onShare、onScrollTo：页面放东西进输入框、要滚到某处时告诉调用方。
// data：{ machines: [{ id, name }], records: [{ kind, id, owner?, spec }], args?, operations?: { [kind]: { [操作名]: (record, input, control) => 结果 } } }
// 页面在第一台机器上，换不了。记录按持有机区分，owner 缺省是它。control 供测试与预览改数据、切断线、发 context、再打开、换主题、让操作变慢或失败。

export const THEMES = {
  light: {
    accent: 'rgba(0, 122, 255, 1)', background: 'rgba(248, 248, 248, 1)', card: 'rgba(250, 250, 250, 1)', fill: 'rgba(0, 0, 0, 0.027)',
    foreground: 'rgba(0, 0, 0, 0.847)', green: 'rgba(52, 199, 89, 1)', hover: 'rgba(0, 0, 0, 0.05)', orange: 'rgba(255, 141, 40, 1)',
    outline: 'rgba(0, 0, 0, 0.11)', red: 'rgba(255, 56, 60, 1)', secondary: 'rgba(0, 0, 0, 0.498)', 'secondary-background': 'rgba(255, 255, 255, 1)',
    selection: 'rgba(0, 0, 0, 0.075)', separator: 'rgba(0, 0, 0, 0.1)', tertiary: 'rgba(0, 0, 0, 0.259)',
  },
  dark: {
    accent: 'rgba(10, 132, 255, 1)', background: 'rgba(30, 30, 30, 1)', card: 'rgba(38, 38, 38, 1)', fill: 'rgba(255, 255, 255, 0.04)',
    foreground: 'rgba(255, 255, 255, 0.847)', green: 'rgba(48, 209, 88, 1)', hover: 'rgba(255, 255, 255, 0.07)', orange: 'rgba(255, 159, 10, 1)',
    outline: 'rgba(255, 255, 255, 0.12)', red: 'rgba(255, 69, 58, 1)', secondary: 'rgba(255, 255, 255, 0.55)', 'secondary-background': 'rgba(44, 44, 46, 1)',
    selection: 'rgba(255, 255, 255, 0.1)', separator: 'rgba(255, 255, 255, 0.1)', tertiary: 'rgba(255, 255, 255, 0.25)',
  },
};
const COMMON = { font: '-apple-system, system-ui, sans-serif', mono: 'ui-monospace, SFMono-Regular, Menlo, monospace', radius: '7px', 'radius-card': '12px' };
const STATE_LIMIT = 128 * 1024;

const json = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const failure = (code, message, effects = 'none') => Object.assign(new Error(message), { code, effects });

export function createFakeCoda(data, { platform = 'mac', theme = 'light', composer = false, onShare, onScrollTo = top => globalThis.window?.scrollTo(0, top) } = {}) {
  const machines = Object.freeze(data.machines.map(({ id, name }) => Object.freeze({ id, name })));
  const machine = machines[0];
  let offline = [], state, version = 0, about = { session: null, args: data.args ?? null, project: null, composer, opening: 0 };
  const records = new Map(), listeners = new Map(), watches = new Set(), slow = new Map(), failing = new Map();
  // 同一个记录 ID 在每台持有机上各是一条。
  const key = ({ kind, id, owner = machine.id }) => `${kind}\n${owner}\n${id}`;
  const put = record => records.set(key(record),
    { owner: machine.id, ...json(record), version: String(++version), updatedAt: new Date().toISOString() });
  for (const record of data.records) put(record);

  // 从某台机器看一条记录：local 是「这台机器自己持有」。
  const seen = (record, at) => ({ ...json(record), local: record.owner === at });
  const select = (kind, filter, at) => [...records.values()].filter(record => record.kind === kind
    && machines.some(member => member.id === record.owner)
    && (filter?.id === undefined || record.id === filter.id)
    && (filter?.scope !== 'local' || record.owner === at)).map(record => seen(record, at));
  const at = options => options?.machine?.id ?? options?.machine ?? machine.id;
  // 按一台机器找记录：它自己持有的优先，没有才是别的机器的。
  const find = (ref, target) => {
    const found = select(ref.kind, { id: ref.id }, target);
    return found.find(entry => entry.owner === target) ?? found[0];
  };

  const emit = (name, value) => {
    for (const listener of listeners.get(name) ?? []) try { listener(value); } catch (error) { console.error(error); }
  };

  // 一次请求：发出时那台机器不应答就失败；之后按设定变慢、失败。
  const request = async (name, target) => {
    const away = offline.includes(target);
    await new Promise(resolve => setTimeout(resolve, slow.get(name) ?? 0));
    if (away) throw failure('unavailable', '那台机器没有应答');
    const set = failing.get(name);
    if (set) throw failure(set.code, set.message ?? set.code, set.effects);
  };

  // 把一个 watch 现在该有的记录同它已经拿到的比，多的 ADDED、变的 MODIFIED、少的 DELETED。
  const sync = watch => {
    const target = watch.machine, now = new Map(select(watch.kind, watch.filter, target).map(entry => [key(entry), entry]));
    const tell = (type, entry) => {
      try { watch.listener(Object.freeze({ type, machine: machines.find(member => member.id === target), id: entry.id, entry })); }
      catch (error) { console.error(error); }
    };
    const before = watch.entries;
    watch.entries = now;
    for (const [held, entry] of before) if (!now.has(held)) tell('DELETED', entry);
    for (const [held, entry] of now) {
      if (!before.has(held)) tell('ADDED', entry);
      else if (JSON.stringify(before.get(held)) !== JSON.stringify(entry)) tell('MODIFIED', entry);
    }
  };
  const syncAll = () => { for (const watch of watches) if (!offline.includes(watch.machine)) sync(watch); };

  const operate = async (ref, operation, input, options) => {
    const target = at(options);
    await request(operation, target);
    const record = find(ref, target);
    if (!record) throw failure('not_found', `没有这条记录：${ref.kind} ${ref.id}`);
    const handler = data.operations?.[ref.kind]?.[operation];
    if (!handler) throw failure('unsupported', `假数据里没有 ${ref.kind} 的操作 ${operation}`);
    return json(await handler(record, json(input) ?? {}, control)) ?? null;
  };

  const api = {
    machine,
    machines,
    get args() { return about.args; },
    get context() { return { ...about }; },
    platform,
    async watch(kind, listener, filter, options) {
      if (!kind.includes('@')) throw new Error(`假桥没有实现按集合名 watch：${kind}`);
      const watch = { kind, listener, filter, machine: at(options), entries: new Map() };
      await request('watch', watch.machine);
      watches.add(watch);
      sync(watch);
      return Object.freeze({ dispose: () => { watches.delete(watch); } });
    },
    async list(kind, filter, options) {
      await request('list', at(options));
      return select(kind, filter, at(options));
    },
    async get(ref, options) {
      await request('get', at(options));
      return find(ref, at(options)) ?? null;
    },
    query: (ref, operation, input, options) => operate(ref, operation, input, options),
    call: (ref, operation, input, options) => operate(ref, operation, input, options),
    on(name, listener) {
      listeners.set(name, [...listeners.get(name) ?? [], listener]);
      // 登记时已有断线的，隔一拍把现在的值补给这一个监听。
      if (name === 'offline' && offline.length) setTimeout(() => { if (offline.length) listener([...offline]); }, 0);
    },
    getState: () => state,
    setState(value) {
      if (JSON.stringify({ value: value ?? null }).length > STATE_LIMIT) throw new Error('要保存的状态过大：至多 128 KiB');
      return state = value;
    },
    async copy(text) { control.copied = text; return null; },
    // 只有放进输入框这一种；要慢、要失败用 control.slow / fail('share', …)。
    async share(item) {
      if (item?.to !== 'composer') throw new Error('假桥只实现了放进输入框');
      await request('share', machine.id);
      if (!about.composer) throw failure('unavailable', '旁边没有这个会话的输入框，回到会话旁再试');
      control.shared = json(item);
      onShare?.(control.shared);
      return null;
    },
    async scroll() { return null; },
    async scrollTo(top) { onScrollTo(Math.max(0, Number(top) || 0)); return null; },
  };

  const control = {
    /** 改 { kind, id, owner? } 这条记录的 spec（只给要改的字段）；没有这条就新建。 */
    write(ref, spec) {
      const { kind, id, owner } = ref, record = records.get(key(ref));
      put({ ...record, kind, id, owner, spec: { ...record?.spec, ...spec } });
      syncAll();
    },
    remove(ref) {
      records.delete(key(ref));
      syncAll();
    },
    /** 现在不应答的机器 ID；空数组是都连得上。 */
    offline(ids) {
      const next = machines.map(member => member.id).filter(id => ids.includes(id));
      if (next.join() === offline.join()) return;
      offline = next;
      emit('offline', [...offline]);
      syncAll();
    },
    /** 换会话、参数或旁边的输入框：{ session?, args?, composer? }。 */
    context(change) {
      about = { ...about, ...change };
      emit('context', { ...about });
    },
    /** 带着 args 又打开一次这一页（点了一条引用）。 */
    open(args) { control.context({ args, opening: about.opening + 1 }); },
    /** 最近一次放进输入框的那一条。 */
    shared: undefined,
    theme(kind) {
      const variables = { ...COMMON, 'font-size': platform === 'ios' ? '17px' : '13px', ...THEMES[kind] };
      const root = globalThis.document?.documentElement;
      if (root) {
        root.classList.remove('coda-light', 'coda-dark');
        root.classList.add(`coda-${kind}`);
        let style = document.getElementById('coda-theme');
        if (!style) {
          style = document.createElement('style');
          style.id = 'coda-theme';
          (document.head ?? root).prepend(style);
        }
        style.textContent = `:root{color-scheme:${kind};${Object.entries(variables).map(([name, value]) => `--coda-${name}:${value}`).join(';')}}`;
      }
      emit('theme', { kind, variables });
    },
    /** 最近一次 copy 的文字；不进真的剪贴板。 */
    copied: undefined,
    /** 让某个操作（或 watch、list、get）慢 ms 毫秒；0 恢复。 */
    slow(operation, ms) { slow.set(operation, ms); },
    /** 让某个操作失败：{ code, message?, effects? }；不给就恢复。 */
    fail(operation, error) { error ? failing.set(operation, error) : failing.delete(operation); },
  };

  globalThis.document?.documentElement.classList.add(`coda-${platform}`);
  control.theme(theme);
  const coda = new Proxy(Object.freeze(api), {
    get(target, name) {
      if (typeof name === 'symbol' || name === 'then' || name in target) return Reflect.get(target, name);
      throw new Error(`假桥没有实现 window.coda.${name}`);
    },
  });
  return { coda, control };
}
