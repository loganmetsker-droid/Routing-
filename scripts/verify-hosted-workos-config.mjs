import { requireReleaseWorkosConfig } from './hosted-workos-config.mjs';

try {
  requireReleaseWorkosConfig(process.env);
  console.log('Required customer and staff WorkOS and browser Access inputs are present and origin-pinned.');
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Hosted WorkOS input preflight failed');
  process.exitCode = 1;
}
