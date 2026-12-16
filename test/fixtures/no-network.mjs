// 预加载：任何 fetch 都立刻报错，用来证明某条路径不访问网络。
globalThis.fetch = url => { throw new Error(`访问了网络：${url}`); };
