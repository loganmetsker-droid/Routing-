import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loopbackOrigin, requirePlanProof, validateOsrmTable } from './verify-stage-road-fixture.mjs';
import { optimizerOrganizationHeader } from './staging-smoke-contracts.mjs';

test('local graph proof cannot send a fixture token to a hosted or decorated URL', () => {
  assert.equal(loopbackOrigin('http://127.0.0.1:43011/', 'TEST'), 'http://127.0.0.1:43011');
  for (const origin of ['https://api.stage.example', 'https://127.0.0.1:43011', 'http://127.0.0.1',
    'http://username:secret@127.0.0.1:43011', 'http://127.0.0.1:43011/elsewhere', 'http://127.0.0.1:43011/?a=1']) {
    assert.throws(() => loopbackOrigin(origin, 'TEST'), /TEST must be an exact loopback HTTP origin with a port/);
  }
});

test('matrix proof rejects missing, unreachable and fabricated zero-distance legs', () => {
  const table = { code: 'Ok', distances: [[0, 1050], [1530, 0]], durations: [[0, 95], [111, 0]] };
  assert.doesNotThrow(() => validateOsrmTable(table, 2));
  for (const fixture of [
    { ...table, distances: null },
    { ...table, durations: [[0, null], [111, 0]] },
    { ...table, distances: [[0, 0], [111, 0]] },
    { ...table, durations: [[0, 95]] },
    { ...table, code: 'NoTable' },
  ]) assert.throws(() => validateOsrmTable(fixture, 2));
});

test('a solve must prove road network input and a complete assignment of distinct fixture stops', () => {
  const request = { objective: 'balanced', stops: [{ id: 'a' }, { id: 'b' }], vehicles: [{ id: 'v' }] };
  const proof = {
    objective_used: 'balanced', unassigned_stop_ids: [],
    provenance: { solver: 'google-or-tools', solver_version: 'fixture', matrix_provider: 'private-osrm',
      matrix_mode: 'road_network', fallback_used: false, location_count: 4, solve_duration_ms: 15, coordinate_coverage_percent: 100 },
    routes: [{ vehicle_id: 'v', total_distance_m: 1200, total_duration_s: 195, ordered_stops: [{ stop_id: 'a' }, { stop_id: 'b' }] }],
  };
  assert.doesNotThrow(() => requirePlanProof(proof, request));
  assert.throws(() => requirePlanProof({ ...proof, provenance: { ...proof.provenance, fallback_used: true } }, request),
    /genuine road-network/);
  assert.throws(() => requirePlanProof({ ...proof, routes: [{ ...proof.routes[0], ordered_stops: [{ stop_id: 'a' }, { stop_id: 'a' }] }] }, request),
    /exactly once/);
});

test('OSRM image pins compilation and serving and keeps the PBF out of runtime', () => {
  const image = readFileSync(new URL('../infrastructure/osrm-staging/Dockerfile', import.meta.url), 'utf8');
  assert.equal(new Set(image.match(/FROM ghcr\.io\/project-osrm\/osrm-backend@sha256:[a-f0-9]{64}/g)).size, 1);
  const [prepare, serve] = image.split(/\n\n(?=FROM)/);
  assert.match(prepare, /sha256sum -c[\s\S]+osrm-extract[\s\S]+osrm-contract/);
  assert.match(serve, /^USER 65532:65532$/m);
  assert.match(serve, /--chown=65532:65532/);
  assert.doesNotMatch(serve, /osrm-extract|osrm-contract|\.osm\.pbf/);
  assert.match(serve, /"--algorithm", "ch"/);
  assert.match(serve, /"--max-table-size", "100"/);
  assert.match(serve, /"--verbosity", "WARNING"/);
});

test('sizing runner refuses a remote Docker daemon before starting fixtures', () => {
  const runner = fileURLToPath(new URL('./run-stage-road-fit.sh', import.meta.url));
  const result = spawnSync('bash', [runner, 'fixture-osrm', 'fixture-optimizer', 'fixture-node'],
    { env: { ...process.env, DOCKER_HOST: 'tcp://127.0.0.1:41234' }, encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /nonlocal Docker endpoint/);
});

test('hosted optimizer proof binds the synthetic tenant header and does not invent a replacement', () => {
  const organization = '10000000-2000-4000-8000-000000000001';
  assert.deepEqual(optimizerOrganizationHeader(organization), { 'x-trovan-organization-id': organization });
  for (const invalid of [undefined, 'not-an-id', organization + '\r\nInjected: yes']) {
    assert.throws(() => optimizerOrganizationHeader(invalid), /verified synthetic staging organization UUID/);
  }
  const staging = readFileSync(new URL('./staging-smoke.mjs', import.meta.url), 'utf8');
  assert.match(staging, /await probeRoutingService\(routingServiceUrl, primaryUser\?\.organizationId\)/);
  assert.match(staging, /'routing-service:\/optimize-authenticated'[\s\S]+?'x-routing-service-token': routingToken,\s+\.\.\.organizationHeader/);
});
