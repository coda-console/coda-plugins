// 独立进程里起一个 observe 占住状态目录（引擎是假的），供 isolate.test.mjs 强杀：node hold-state.mjs <状态目录> <引擎占位文件>。引擎就绪后打一行 held。
import { Observe } from '../../../plugins/observe/main.mjs';
import { fakeCoda, fakeSpawn, until } from './fakes.mjs';

const [dir, binary] = process.argv.slice(2);
const observe = new Observe(fakeCoda(dir, fakeSpawn()), { binary });
await observe.start();
await until(() => observe.engine.status().state === 'ready');
console.log('held');
setInterval(() => {}, 60_000);
