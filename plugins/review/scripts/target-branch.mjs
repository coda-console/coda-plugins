import { spawnSync } from 'node:child_process';
import { json } from './step.mjs';

const target = (json('CODA_PLUGIN_SETTINGS', {})['review.targetBranch'] ?? '').trim();
if (target) console.log(target);
else {
  // origin 的默认分支问 Git：多个远端时 gh 答的可能是 upstream 的。
  const done = spawnSync('git', ['ls-remote', '--symref', 'origin', 'HEAD'], { encoding: 'utf8' });
  const branch = /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(done.stdout ?? '')?.[1];
  if (!branch) {
    console.error(`读不到仓库默认分支：${done.error?.message || done.stderr?.trim() || 'origin 的 HEAD 没有指向分支'}`);
    process.exit(1);
  }
  console.log(branch);
}
