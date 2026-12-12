import { requireReleaseWorkosConfig } from './hosted-workos-config.mjs';
import { readPersistenceCase, requireHostedTargets } from './hosted-fleet-cases.mjs';

try {
  requireReleaseWorkosConfig(process.env);
  if (process.env.TROVAN_REQUIRE_HOSTED_PERSISTENCE === 'true') {
    const config = readPersistenceCase(process.env);
    requireHostedTargets(process.env, 'staff', new URL(process.env.STAFF_FRONTEND_URL).origin,
      config.backendOrigin, config.frontendOrigin);
  }
  console.log('Required customer and staff WorkOS and browser Access inputs are present and origin-pinned.');
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Hosted WorkOS input preflight failed');
  process.exitCode = 1;
}
