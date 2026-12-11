// Route only the real agy child to the loopback Gemini fixture, as in the friend-runtime test.
import childProcess from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import './packaged-login-fixture.mjs';

const spawn = childProcess.spawn;
childProcess.spawn = (command, args, options) => {
  if (command === JSON.parse(process.env.CODA_TOOLS).agy) {
    const settings = join(options.env.HOME, '.gemini/antigravity-cli/settings.json');
    writeFileSync(settings, JSON.stringify({ ...JSON.parse(readFileSync(settings, 'utf8')), modelProvider: 'gemini' }));
    options.env.GEMINI_API_KEY = 'fake-local-only';
    options.env.GOOGLE_GEMINI_BASE_URL = process.env.FIXTURE_GEMINI;
  }
  return spawn(command, args, options);
};
syncBuiltinESMExports();
