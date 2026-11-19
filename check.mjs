import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const run = spawnSync(process.execPath, ['--test', 'tests/*.test.mjs'], { cwd: fileURLToPath(new URL('.', import.meta.url)), stdio: 'inherit' });
process.exitCode = run.status ?? 1;
