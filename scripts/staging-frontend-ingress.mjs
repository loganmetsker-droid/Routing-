import { pathToFileURL } from 'node:url';
import { assertAnonymousAccessDenied } from './protected-staging-fetch.mjs';

const stageSurfaces = [
  { key: 'FRONTEND_URL', origin: 'https://customer-stage.trytrovan.com', paths: ['/', '/api/marketing-leads', '/api/marketing-leads/health'] },
  { key: 'STAFF_FRONTEND_URL', origin: 'https://staff-stage.trytrovan.com', paths: ['/', '/login'] },
];

export async function verifyStagingFrontendIngress(env = process.env, { fetchImpl = fetch } = {}) {
  if (env.TROVAN_RELEASE_TARGET !== 'staging') throw new Error('Frontend ingress preflight requires the staging release target');
  for (const { key, origin } of stageSurfaces) {
    if (env[key] !== origin) throw new Error(`${key} must match the dedicated staging Worker custom hostname (${origin})`);
  }
  const probes = stageSurfaces.flatMap(({ key, origin, paths }) => paths.map((path) => ({ key, origin, path })));
  await Promise.all(probes.map(async ({ key, origin, path }) => {
    try {
      await assertAnonymousAccessDenied(new URL(path, origin), fetchImpl);
    } catch {
      throw new Error(`${key} ${path} did not prove anonymous denial before deployment; confirm hostname, TLS and Access policy`);
    }
  }));
  return { ok: true, anonymousDenials: probes.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  verifyStagingFrontendIngress()
    .then((result) => console.log(JSON.stringify(result)))
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
