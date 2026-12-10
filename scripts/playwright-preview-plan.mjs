import { resolve } from 'node:path';
import { publicRouteShells, readPublicRouteCatalog } from './public-route-metadata.mjs';

const viteBinary = '../node_modules/vite/bin/vite.js';

export async function isExpectedMock(response) {
  const body = await response.json().catch(() => null);
  return response.ok && body?.status === 'ok' && body?.mode === 'mock-preview';
}

export function writePlaywrightPreviewMetadata(plan) {
  return publicRouteShells({ distRoot: plan.outDir, catalog: readPublicRouteCatalog() });
}

export function createPlaywrightPreviewPlan(rootDir, rawPort, host) {
  if (host !== '127.0.0.1' && host !== 'localhost') {
    throw new Error('Playwright preview requires a loopback host: 127.0.0.1 or localhost.');
  }
  const loopback = '127.0.0.1';
  const portText = String(rawPort);
  const port = Number(portText);
  if (!/^[1-9]\d{0,4}$/.test(portText) || !Number.isInteger(port) || port > 65535) {
    throw new Error('PLAYWRIGHT_FRONTEND_PORT must be a valid TCP port');
  }

  // Keep the mock-auth build separate from frontend/dist, which production
  // builds may replace while a long Playwright run is in progress.
  const outDir = resolve(rootDir, 'frontend', '.tmp', `playwright-preview-${port}`);
  return {
    host: loopback,
    port: portText,
    outDir,
    buildArgs: [viteBinary, 'build', '--mode', 'test', '--outDir', outDir],
    previewArgs: [viteBinary, 'preview', '--mode', 'test', '--host', loopback,
      '--port', portText, '--strictPort', '--outDir', outDir],
  };
}
