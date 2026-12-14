import { findPi, piVersion, supportedVersion } from './pi-command.mjs';
import { catalog } from './isolated-providers.mjs';

const command = findPi(JSON.parse(process.env.CODA_PLUGIN_SETTINGS || '{}'));
const [version, directory] = await Promise.all([piVersion(command), catalog()]);
process.stdout.write(JSON.stringify({ installed: supportedVersion(version), ...directory }));
