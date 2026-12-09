import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { makeReleaseFetch } from './protected-staging-fetch.mjs';
import { publicRouteFileEntries, readPublicRouteCatalog } from './public-route-metadata.mjs';

const isCodeAsset = (name) => /\.(?:js|css)$/.test(name);

function inventoryHtml(buildDir, path, requestPath) {
  const parts = path.split('/');
  for (let i = 1; i < parts.length; i += 1) {
    const parent = lstatSync(resolve(buildDir, ...parts.slice(0, i)));
    if (!parent.isDirectory()) throw new Error(`Build HTML directory for ${path} must be a regular directory`);
  }
  const absolute = resolve(buildDir, path);
  const stat = lstatSync(absolute);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`Build HTML entrypoint must be a regular file: ${absolute}`);
  }
  const contents = readFileSync(absolute);
  if (contents.length === 0) throw new Error(`Build HTML entrypoint is empty: ${absolute}`);
  return {
    path, requestPath, contentType: 'text/html',
    bytes: contents.length, sha256: createHash('sha256').update(contents).digest('hex'),
  };
}

export function inventoryHtmlEntrypoint(buildDir) {
  return inventoryHtml(buildDir, 'index.html', '/');
}

export function inventoryCodeAssets(buildDir) {
  const assetsDir = resolve(buildDir, 'assets');
  const assets = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolute = join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`Build assets may not contain symlinks: ${entry.name}`);
      }
      if (entry.isDirectory()) {
        visit(absolute);
      } else if (entry.isFile() && isCodeAsset(entry.name)) {
        const path = relative(buildDir, absolute).split(sep).join('/');
        const contents = readFileSync(absolute);
        assets.push({
          path,
          bytes: contents.length,
          sha256: createHash('sha256').update(contents).digest('hex'),
        });
      }
    }
  };
  visit(assetsDir);
  if (assets.length === 0) {
    throw new Error(`No JavaScript or CSS assets found in ${assetsDir}`);
  }
  return assets.sort((left, right) => left.path.localeCompare(right.path));
}

function reviewedOrigin(value, label) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw new Error(`${label} must be a credential-free HTTPS origin`);
  }
  return url;
}

async function readBoundedResponse(response, expectedBytes) {
  if (!response.body) throw new Error('response has no body');
  const digest = createHash('sha256');
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > expectedBytes) {
      throw new Error('response is larger than the build asset');
    }
    digest.update(chunk);
  }
  return { bytes, sha256: digest.digest('hex') };
}

async function verifyAsset(asset, origin, fetchImpl) {
  const url = new URL(asset.requestPath || `/${asset.path.split('/').map(encodeURIComponent).join('/')}`, origin);
  const response = await fetchImpl(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(15_000),
  });
  try {
    if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
    if (asset.contentType && response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== asset.contentType) {
      throw new Error(`Content-Type must be ${asset.contentType}`);
    }
    const observed = await readBoundedResponse(response, asset.bytes);
    if (observed.bytes !== asset.bytes || observed.sha256 !== asset.sha256) {
      throw new Error('bytes or SHA-256 do not match the exact build');
    }
  } finally {
    if (response.body && !response.bodyUsed) await response.body.cancel().catch(() => {});
  }
}

export async function verifyDeployedCodeAssets({
  customerDir,
  staffDir,
  customerUrl,
  staffUrl,
  customerCatalog,
  fetchImpl = fetch,
  attempts = 3,
  retryDelayMs = 2_000,
}) {
  if (!Number.isSafeInteger(attempts) || attempts < 1) throw new Error('Exact-build verification requires at least one attempt');
  const customerRoutes = publicRouteFileEntries(customerCatalog)
    .map(({ route, file }) => inventoryHtml(customerDir, file, route));
  const surfaces = [
    { name: 'customer', origin: reviewedOrigin(customerUrl, 'FRONTEND_URL'), html: customerRoutes, assets: inventoryCodeAssets(customerDir) },
    { name: 'staff', origin: reviewedOrigin(staffUrl, 'STAFF_FRONTEND_URL'), html: [inventoryHtmlEntrypoint(staffDir)], assets: inventoryCodeAssets(staffDir) },
  ];
  for (const surface of surfaces) {
    for (const asset of [...surface.html, ...surface.assets]) {
      let lastError;
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
          await verifyAsset(asset, surface.origin, fetchImpl);
          lastError = undefined;
          break;
        } catch (error) {
          lastError = error;
          if (attempt < attempts) {
            await new Promise((done) => setTimeout(done, retryDelayMs));
          }
        }
      }
      if (lastError) {
        throw new Error(`${surface.name} ${asset.path} failed exact-build verification: ${lastError.message}`);
      }
    }
  }
  return {
    ok: true,
    customerAssets: surfaces[0].assets.length,
    staffAssets: surfaces[1].assets.length,
    customerHtmlSha256: customerRoutes.find(({ requestPath }) => requestPath === '/').sha256,
    customerHtmlRoutes: customerRoutes.map(({ requestPath, sha256 }) => ({ path: requestPath, sha256 })),
    staffHtmlSha256: surfaces[1].html[0].sha256,
    verifiedBytes: surfaces.flatMap((surface) => [...surface.html, ...surface.assets])
      .reduce((total, asset) => total + asset.bytes, 0),
  };
}

async function main() {
  const result = await verifyDeployedCodeAssets({
    customerDir: resolve('frontend/dist'),
    staffDir: resolve('frontend/dist-staff'),
    customerUrl: process.env.FRONTEND_URL,
    staffUrl: process.env.STAFF_FRONTEND_URL,
    customerCatalog: readPublicRouteCatalog(),
    fetchImpl: makeReleaseFetch([process.env.FRONTEND_URL, process.env.STAFF_FRONTEND_URL]),
  });
  const evidence = { ...result, releaseSha: process.env.RELEASE_SHA };
  if (process.env.RELEASE_ASSET_EVIDENCE_PATH) {
    writeFileSync(resolve(process.env.RELEASE_ASSET_EVIDENCE_PATH), `${JSON.stringify(evidence, null, 2)}\n`);
  }
  console.log(JSON.stringify(evidence, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
