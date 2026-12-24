import { Provider } from './lib/provider.mjs';
export async function activate(coda) {
  const provider = new Provider(coda);
  // 启动没成时也要停掉已经开始的 Bot 监听和计时器。
  coda.onDispose(() => provider.stop());
  await provider.start();
}
