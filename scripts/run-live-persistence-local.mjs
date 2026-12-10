// Never takes a customer target, database, identity or password as input.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { withFirstFleetLocalStack } from './first-fleet-local-stack.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
try {
  await withFirstFleetLocalStack(async ({ api, web, ownerEmail, password }) => {
    const testRun = spawnSync(process.execPath, ['node_modules/@playwright/test/cli.js', 'test',
      'e2e/live-persistence.spec.ts', '--project=chromium', '--workers=1', '--retries=0'], {
      cwd: root, timeout: 330_000, encoding: 'utf8', maxBuffer: 2_000_000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
        PLAYWRIGHT_CHANNEL: process.env.PLAYWRIGHT_CHANNEL || undefined,
        PLAYWRIGHT_SKIP_WEBSERVER: 'true', PLAYWRIGHT_LIVE_PERSISTENCE: 'true',
        PLAYWRIGHT_BASE_URL: web, LAUNCH_AUDIT_API_URL: api,
        LAUNCH_AUDIT_EMAIL: ownerEmail, LAUNCH_AUDIT_PASSWORD: password,
        PLAYWRIGHT_OUTPUT_DIR: '.tmp/playwright/isolated-persistence',
      },
    });
    const output = ((testRun.stdout || '') + (testRun.stderr || '')).replaceAll(password, '[redacted]');
    process.stdout.write(output);
    if (testRun.status !== 0) throw new Error('Isolated persistence browser failed; inspect the last confirmed checkpoint before rerunning');
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Local persistence rehearsal failed');
  process.exitCode = 1;
}
