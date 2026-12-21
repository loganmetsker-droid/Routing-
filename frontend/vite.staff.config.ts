import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { assertStaffBuildPolicy } from '../scripts/staff-build-policy.mjs';
import { assertProtectedProductionBuild, assertProtectedStagingBuild } from './staging-build-env.mjs';

const frontendRoot = fileURLToPath(new URL('.', import.meta.url));
const staffRoot = path.resolve(frontendRoot, 'staff');
const assets = ['trovan-half-script.png'];

export default defineConfig(({ mode, command }) => {
  const staging = mode === 'staff-staging';
  const releaseProduction = mode === 'staff-release-production';
  const protectedBuild = staging || releaseProduction;
  const env = protectedBuild ? process.env : { ...loadEnv(mode, frontendRoot, ''), ...process.env };
  assertStaffBuildPolicy({ mode, env, command });
  if (staging) assertProtectedStagingBuild(env, { staff: true });
  if (releaseProduction) assertProtectedProductionBuild(env, { staff: true });
  return {
    root: staffRoot,
    publicDir: false,
    envDir: protectedBuild ? false : frontendRoot,
    plugins: [react(), {
      name: 'emit-staff-static-assets',
      configureServer(server) {
        server.middlewares.use((request, response, next) => {
          const name = request.url?.replace(/^\/brand\/assets\//, '');
          if (!request.url?.startsWith('/brand/assets/') || !name || !assets.includes(name)) return next();
          response.setHeader('Content-Type', name.endsWith('.svg') ? 'image/svg+xml' : 'image/png');
          fs.createReadStream(path.resolve(frontendRoot, 'public/brand/assets', name)).pipe(response);
        });
      },
      generateBundle() {
        for (const name of assets) {
          this.emitFile({ type: 'asset', fileName: `brand/assets/${name}`,
            source: fs.readFileSync(path.resolve(frontendRoot, 'public/brand/assets', name)) });
        }
        this.emitFile({ type: 'asset', fileName: '_headers',
          source: fs.readFileSync(path.resolve(frontendRoot, 'public/_headers')) });
      },
    }],
    resolve: { alias: { '@shared': path.resolve(frontendRoot, '../shared') } },
    server: { host: '127.0.0.1', port: 5190, strictPort: true,
      fs: { allow: [frontendRoot, path.resolve(frontendRoot, '../shared')] },
      proxy: env.VITE_STAFF_WORKSPACE_FIXTURE === 'true' ? undefined :
        { '/api': { target: 'http://127.0.0.1:3000', changeOrigin: true } } },
    build: { outDir: path.resolve(frontendRoot, 'dist-staff'), emptyOutDir: true, sourcemap: false },
  };
});
