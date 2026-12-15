import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { optimizerOrganizationHeader, validateRoutingProvenance, validateRoutingReadiness } from './staging-smoke-contracts.mjs';

const depot = [39.0997, -94.5786];
const stagedSmokeStops = [[39.1068, -94.5704], [39.0839, -94.5854]];

async function waitForLocalHttp(url) {
  // The network-isolated Mac fixture starts a docker-exec relay for each
  // connection. Avoid piling up one-second retries during cold emulation.
  const until = Date.now() + 60_000;
  while (Date.now() < until) {
    try {
      const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5_000) });
      await response.body?.cancel();
      if (response.ok) return;
    } catch { /* Start up the local fixture, never retarget it. */ }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error('Disposable road fixture did not become ready at ' + new URL(url).pathname.split('/').slice(0, 2).join('/'));
}

export function loopbackOrigin(value, name) {
  try {
    const url = new URL(value);
    if (url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port &&
        (value === url.origin || value === url.origin + '/')) return url.origin;
  } catch { /* Do not print origins supplied by the caller. */ }
  throw new Error(name + ' must be an exact loopback HTTP origin with a port');
}

export function validateOsrmTable(value, points) {
  assert.equal(value?.code, 'Ok', 'OSRM did not return a valid table');
  for (const field of ['durations', 'distances']) {
    const matrix = value[field];
    assert.equal(matrix?.length, points, field + ' row count');
    for (const [i, row] of matrix.entries()) {
      assert.equal(row?.length, points, field + ' column count');
      assert.ok(row.every((cell, j) => typeof cell === 'number' && Number.isFinite(cell) &&
        (i === j ? cell === 0 : cell > 0)), field + ' must have positive distinct legs and exact zero diagonal');
    }
  }
}

export function requirePlanProof(value, body) {
  assert.deepEqual(validateRoutingProvenance(value?.provenance), [], 'Optimizer provenance must prove genuine road-network inputs');
  assert.equal(value.provenance.location_count, body.stops.length + body.vehicles.length * 2);
  assert.equal(value.objective_used, body.objective);
  assert.deepEqual(value.unassigned_stop_ids, [], 'Synthetic fixture has no unassigned stops');
  const declaredVehicles = new Set(body.vehicles.map(({ id }) => id));
  const deliveredStops = value.routes.flatMap((route) => {
    assert.ok(declaredVehicles.delete(route.vehicle_id), 'Each returned route must use a distinct declared vehicle');
    assert.ok(route.total_distance_m > 0 && route.total_duration_s > 0, 'Routes must record distance and time');
    return route.ordered_stops.map(({ stop_id }) => stop_id);
  });
  assert.deepEqual(deliveredStops.sort(), body.stops.map(({ id }) => id).sort(), 'All synthetic stops must appear exactly once');
}

function makePlan(points, count) {
  return {
    plan_date: '2026-11-21T16:00:00.000Z',
    objective: 'balanced',
    vehicles: Array.from({ length: count }, (_, i) => ({
      id: 'vehicle-' + i, start_lat: depot[0] + i * 0.017, start_lng: depot[1] - i * 0.017,
      capacity_weight: 5_000, capacity_volume: 50, max_route_minutes: 480,
    })),
    stops: points.map(([lat, lng], i) => ({
      id: 'fixture-stop-' + i, lat, lng, service_minutes: 8, priority: 3, weight: 100, volume: 1,
    })),
  };
}

async function get(url, init = {}, statuses = [200]) {
  const response = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(25_000) });
  if (!statuses.includes(response.status)) {
    await response.body?.cancel();
    throw new Error('Unexpected local fixture HTTP status ' + response.status);
  }
  return response.json();
}

export async function verifyStageRoadFixture(env = process.env, { staggeredShifts = false } = {}) {
  const osrm = loopbackOrigin(env.LOCAL_OSRM_URL, 'LOCAL_OSRM_URL');
  const optimizer = loopbackOrigin(env.LOCAL_OPTIMIZER_URL, 'LOCAL_OPTIMIZER_URL');
  if (optimizer === osrm) throw new Error('The two loopback services must be separate');
  const internalToken = env.LOCAL_ROAD_FIXTURE_TOKEN;
  if (!internalToken?.startsWith('synthetic-local-')) throw new Error('Use only a disposable local fixture token');
  const auth = { 'x-routing-service-token': internalToken };
  await Promise.all([
    waitForLocalHttp(osrm + '/nearest/v1/driving/-94.5786,39.0997'),
    waitForLocalHttp(optimizer + '/health'),
  ]);
  const measurements = [];
  async function table(points, label) {
    const start = performance.now();
    const coordinates = points.map(([lat, lng]) => lng.toFixed(6) + ',' + lat.toFixed(6)).join(';');
    validateOsrmTable(await get(osrm + '/table/v1/driving/' + coordinates + '?annotations=duration,distance'), points.length);
    measurements.push({ operation: label, points: points.length, elapsedMs: Math.round(performance.now() - start) });
  }
  const grid = Array.from({ length: 100 }, (_, i) => [
    39.042 + Math.floor(i / 10) * 0.01217, -94.677 + (i % 10) * 0.01733,
  ]);
  await table([depot, ...stagedSmokeStops], 'release-smoke table');
  await table(grid, '100-point table');
  await get(optimizer + '/health/readiness', {}, [401, 403]);
  assert.deepEqual(validateRoutingReadiness(await get(optimizer + '/health/readiness', { headers: auth })), []);
  const organization = optimizerOrganizationHeader('10000000-2000-4000-8000-000000000001');
  const rejectUnscoped = await get(optimizer + '/optimize', {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify(makePlan(stagedSmokeStops, 1)),
  }, [400]);
  assert.equal(rejectUnscoped.detail, 'organization identity required');
  for (const [points, vehicles, label] of [
    [stagedSmokeStops, 1, 'release-smoke solve'],
    [grid.filter((_, i) => i % 4 === 0).slice(0, 24), 4, '24-stop synthetic fleet'],
  ]) {
    const request = makePlan(points, vehicles);
    const start = performance.now();
    const proof = await get(optimizer + '/optimize', {
      method: 'POST', headers: { ...auth, ...organization, 'Content-Type': 'application/json' }, body: JSON.stringify(request),
    });
    requirePlanProof(proof, request);
    measurements.push({ operation: label, stops: points.length, vehicles, elapsedMs: Math.round(performance.now() - start) });
  }
  if (staggeredShifts) {
    const request = makePlan(stagedSmokeStops, 2);
    request.vehicles[1].start_offset_seconds = 4 * 3600;
    for (const [index, stop] of request.stops.entries()) {
      stop.allowed_vehicle_ids = [request.vehicles[index].id];
      stop.tw_start = index ? '2026-11-21T20:00:00.000Z' : '2026-11-21T16:00:00.000Z';
      stop.tw_end = index ? '2026-11-21T21:00:00.000Z' : '2026-11-21T17:00:00.000Z';
      request.vehicles[index].max_route_minutes = 60;
    }
    const proof = await get(optimizer + '/optimize', {
      method: 'POST', headers: { ...auth, ...organization, 'Content-Type': 'application/json' }, body: JSON.stringify(request),
    });
    requirePlanProof(proof, request);
    for (const [index, stop] of request.stops.entries()) {
      const route = proof.routes.find(r => r.vehicle_id === request.vehicles[index].id);
      assert.equal(route?.start_offset_seconds, index * 4 * 3600, 'Optimizer must confirm each solved shift start');
      assert.deepEqual(route.ordered_stops.map(s => s.stop_id), [stop.id]);
      const eta = Date.parse(route.ordered_stops[0].eta);
      assert.ok(eta >= Date.parse(stop.tw_start) && eta <= Date.parse(stop.tw_end), 'Arrival outside shift');
      assert.ok(route.total_duration_s <= 3600 && eta < Date.parse(stop.tw_start) + route.total_duration_s * 1000,
        'Elapsed route duration must include service and return, not time before departure');
    }
    console.log('PASS real road solver: two vehicles four hours apart, each served its own stop inside its one-hour shift.');
  }
  return { ok: true, scope: 'local synthetic Kansas City road fixture', measurements };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(await verifyStageRoadFixture(), null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Local stage road fixture verification failed');
    process.exitCode = 1;
  }
}
