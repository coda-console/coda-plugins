// `feishu-cli` on a session's PATH (`contributes.commands`): lib/cli-runner.mjs, ending as the native CLI ended (by its signal too).
import { run } from '../lib/cli-runner.mjs';

const { code, signal } = await run(process.argv.slice(2));
if (signal) process.kill(process.pid, signal);
else process.exitCode = code ?? 1;
