import { Updates } from './updates.mjs';

export async function command(updates, args) {
  if (args.length === 1 && args[0] === 'status') return updates.status();
  if (args.length === 2 && args[0] === 'install') return updates.install(args[1]);
  throw new Error('用法：coda-preview-update install <zip> | status');
}

if (import.meta.main) {
  let updates;
  try {
    if (process.platform !== 'darwin') throw new Error('仅支持 macOS');
    updates = new Updates(process.env.CODA_PLUGIN_STATE);
    console.log(JSON.stringify(await command(updates, process.argv.slice(2))));
  } catch (error) {
    console.log(JSON.stringify({ error: error.message }));
    process.exitCode = 1;
  } finally {
    updates?.db.close();
  }
}
