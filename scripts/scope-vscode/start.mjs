// Separate from wire logging so a launch without initialize is visible.
import { echoName } from './migration.mjs';
import { appendFileSync, readFileSync } from 'node:fs';
appendFileSync('/work/starts.jsonl', JSON.stringify({ pid: process.pid, source: process.argv[3] }) + '\n');
process.env.MCPM_NATIVE_WORK = '/work';
const { binding } = JSON.parse(readFileSync('/work/fixture.json', 'utf8'));
await import('./peer.mjs?migrationEcho=' + echoName(process.argv[3], binding));
