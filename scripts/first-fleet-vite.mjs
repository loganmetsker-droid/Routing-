import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createServer } from 'vite';

// Invoked only as a child of first-fleet-local-stack. Never use the normal
// development proxy (which might point at a different developer's API).
const { FLEET_WEB_PORT: value, VITE_REST_API_URL: api, TMPDIR: scratch } = process.env;
const port = Number(value);
assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
assert.match(api, /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/);
assert.ok(scratch && /\/trovan-first-fleet-[a-z0-9]{6}$/i.test(scratch));
const server = await createServer({
  mode: 'test', envDir: false, cacheDir: join(scratch, 'vite-cache'), clearScreen: false,
  server: { host: '127.0.0.1', port, strictPort: true, hmr: false, proxy: { '/api': { target: api } } },
});
await server.listen();
for (const signal of ['SIGINT','SIGTERM']) process.once(signal, () => { void server.close().then(() => process.exit(0)); });
