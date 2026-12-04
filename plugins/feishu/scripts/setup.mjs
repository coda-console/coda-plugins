// The plugin's setup (`contributes.setup`), which Coda runs on each machine when the user installs or updates the plugin: it
// ends well once the native feishu-cli of the fixed release is at `<state>/bin/feishu-cli` (lib/install.mjs), downloading and
// checking it when it is not. Why it is not is said in one line on standard error.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { VERSION, install } from '../lib/install.mjs';

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const { path, installed } = await install();
    console.log(`feishu-cli ${VERSION}${installed ? ' 已安装' : ''}：${path}`);
  } catch (error) {
    console.error(String(error.message).replace(/\s+/g, ' ').trim());
    process.exit(1);
  }
}
