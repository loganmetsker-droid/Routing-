import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), 'start_stable.sh'), 'utf8');
const shellQuote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;

function sourceFunction(name) {
  const match = script.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, 'm'));
  assert.ok(match, `Missing ${name} function in start_stable.sh`);
  return match[0];
}

function runConfiguration(body) {
  // Source only the exact configuration functions, never the script's stop/start side effects.
  const command = [
    'set -euo pipefail',
    `NODE_BIN=${shellQuote(process.execPath)}`,
    'log() { :; }',
    'join_csv_unique() { printf "%s" "$1"; }',
    sourceFunction('select_backend_port'),
    sourceFunction('normalize_frontend_env'),
    sourceFunction('normalize_database_env'),
    body,
  ].join('\n');
  const result = spawnSync('bash', ['-c', command], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test('local-only mode binds both servers to loopback even when a broad host was configured', () => {
  const output = runConfiguration(`
    LAN_EXPOSE=0 PUBLIC_HOST=127.0.0.1 BACKEND_PORT=3001 FRONTEND_PORT=5184
    HOST=0.0.0.0 FRONTEND_BIND_HOST=0.0.0.0 BACKEND_URL=http://127.0.0.1:3001
    tcp_check() { return 1; }
    select_backend_port
    normalize_frontend_env
    printf '%s|%s' "$HOST" "$FRONTEND_BIND_HOST"
  `);
  assert.equal(output, '127.0.0.1|127.0.0.1');
});

test('LAN mode retains explicitly selected bind hosts', () => {
  const output = runConfiguration(`
    LAN_EXPOSE=1 PUBLIC_HOST=192.0.2.5 BACKEND_PORT=3001 FRONTEND_PORT=5184
    HOST=192.0.2.5 FRONTEND_BIND_HOST=192.0.2.5 BACKEND_URL=http://192.0.2.5:3001
    tcp_check() { return 1; }
    select_backend_port
    normalize_frontend_env
    printf '%s|%s' "$HOST" "$FRONTEND_BIND_HOST"
  `);
  assert.equal(output, '192.0.2.5|192.0.2.5');
});

test('an unavailable explicit database URL never retargets credentials to a local listener', () => {
  const configured = 'postgresql://synthetic-user:synthetic-password@db.example.test:5444/trovan';
  const output = runConfiguration(`
    DATABASE_URL=${shellQuote(configured)}
    tcp_check() { [[ "$1:$2" == '127.0.0.1:5432' ]]; }
    if normalize_database_env; then printf 'accepted|%s' "$DATABASE_URL"; else printf 'rejected|%s' "$DATABASE_URL"; fi
  `);
  assert.equal(output, `rejected|${configured}`);
});

test('an unavailable explicit host also fails closed instead of using localhost', () => {
  const output = runConfiguration(`
    DATABASE_HOST=db.example.test DATABASE_PORT=5444
    tcp_check() { [[ "$1:$2" == '127.0.0.1:5432' ]]; }
    if normalize_database_env; then printf 'accepted|%s' "$DATABASE_HOST"; else printf 'rejected|%s' "$DATABASE_HOST"; fi
  `);
  assert.equal(output, 'rejected|db.example.test');
});

test('the implicit localhost default can still resolve to the loopback address', () => {
  const output = runConfiguration(`
    tcp_check() { [[ "$1:$2" == '127.0.0.1:5432' ]]; }
    if normalize_database_env; then printf 'accepted|%s' "$DATABASE_HOST"; else printf 'rejected'; fi
  `);
  assert.equal(output, 'accepted|127.0.0.1');
});

test('a malformed explicit database URL fails before any fallback', () => {
  const output = runConfiguration(`
    DATABASE_URL=not-a-database-url
    tcp_check() { [[ "$1:$2" == '127.0.0.1:5432' ]]; }
    if normalize_database_env; then printf 'accepted'; else printf 'rejected'; fi
  `);
  assert.equal(output, 'rejected');
});
