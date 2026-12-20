#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { generate } from '../plugins/nocturne/scripts/generate-artifacts.mjs';

export { generate };
if (process.argv[1] === fileURLToPath(import.meta.url)) generate();
