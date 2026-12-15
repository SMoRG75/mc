import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

// Match CI in a fresh worktree without replacing existing dependencies.
if (!existsSync('node_modules')) {
  const result = spawnSync('npm', ['ci'], {
    env: { ...process.env, MQIJS_NOREDIST: 'true' },
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
