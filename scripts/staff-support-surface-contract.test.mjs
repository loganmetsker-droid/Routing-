import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  APPROVED_SUPPORT_WRITE_IDS,
  assertStaffWorkspaceFailClosed,
  assertSupportBackendReadGate,
  assertSupportControllerBoundary,
  assertSupportMutationsGuarded,
  assertSupportWriteAllowlist,
  collectRepositorySurfaces,
  collectSurfacesFromSource,
  INVENTORIED_SURFACE_SHA256,
  surfaceDigest,
  verifyRepositorySurfaceContract,
} from './staff-support-surface-contract.mjs';

test('current backend entry points match the frozen inventory and narrow support allowlist', () => {
  const surfaces = verifyRepositorySurfaceContract();
  assert.equal(surfaces.length, 264);
  const passive = surfaces.filter(({ route }) => route === 'GET auth/session-status');
  assert.deepEqual(passive.map(({ id }) => id), [
    'HTTP_READ|backend/src/modules/auth/auth.controller.ts|AuthController.sessionStatus|GET auth/session-status',
  ]);
  assert.ok(!APPROVED_SUPPORT_WRITE_IDS.includes(passive[0].id));
  const beforeProbe = surfaces.filter(entry => entry !== passive[0]);
  assert.equal(surfaceDigest(beforeProbe), 'aa20957168ee9270ebbd07259b36413b152dc9f750f0db8774512fee9ff840af');
  const receipt = surfaces.filter(({ route }) => route === 'GET route-run-stops/:id/proof-actions/:actionId');
  assert.deepEqual(receipt.map(({ id }) => id), [
    'HTTP_READ|backend/src/modules/dispatch/route-runs.controller.ts|RouteRunsController.proofReceipt|GET route-run-stops/:id/proof-actions/:actionId',
  ]);
  assert.ok(!APPROVED_SUPPORT_WRITE_IDS.includes(receipt[0].id));
  // Removing the one actor-scoped retry lookup must reproduce the entire prior inventory.
  assert.equal(surfaceDigest(beforeProbe.filter(entry => entry !== receipt[0])),
    '9bf8f7e2d76093b8425967e1b7c102208b84f99cec393028713a596a129c5445');
  const signature = surfaces.filter(({ route }) => route === 'POST jobs/:id/signature-policy');
  assert.deepEqual(signature.map(({ id }) => id), [
    'HTTP_WRITE|backend/src/modules/jobs/jobs.controller.ts|JobsController.setSignaturePolicy|POST jobs/:id/signature-policy',
  ]);
  assert.ok(!APPROVED_SUPPORT_WRITE_IDS.includes(signature[0].id));
  const cargo = surfaces.filter(({ route }) => route.startsWith('GET jobs/cargo-profiles') ||
    route === 'POST jobs/cargo-profiles' || route === 'POST jobs/:id/confirm-cargo');
  assert.deepEqual(cargo.map(({ route }) => route).sort(),
    ['GET jobs/cargo-profiles', 'POST jobs/:id/confirm-cargo', 'POST jobs/cargo-profiles']);
  assert.ok(cargo.every(({ file, id }) => file.endsWith('/jobs/jobs.controller.ts') &&
    !APPROVED_SUPPORT_WRITE_IDS.includes(id)));
  assert.equal(surfaceDigest(surfaces), INVENTORIED_SURFACE_SHA256);
  assert.deepEqual(
    surfaces.filter(({ kind, file }) => kind === 'HTTP_WRITE' &&
      file.endsWith('/staff-support-sessions.controller.ts')).map(({ id }) => id).sort(),
    APPROVED_SUPPORT_WRITE_IDS,
  );
});

test('parser inventories HTTP, GraphQL, socket, background, and file entry points', () => {
  const source = `
    @Controller('example')
    class ExampleController {
      @Get('read') read() {}
      @Post('upload') @UseInterceptors(FileInterceptor('file'))
      upload(@UploadedFile() file: unknown) {}
      @Mutation(() => Boolean) mutate() {}
      @SubscribeMessage('driver:location') location() {}
      @Cron(CronExpression.EVERY_MINUTE) tick() {}
    }
  `;
  const kinds = collectSurfacesFromSource('example.ts', source).map(({ kind }) => kind).sort();
  assert.deepEqual(kinds, ['BACKGROUND', 'FILE_UPLOAD', 'GRAPHQL_MUTATION',
    'HTTP_READ', 'HTTP_WRITE', 'SOCKET_MESSAGE']);
});

test('signed pilot terms read is a staff finance endpoint, not a customer support operation', () => {
  const surfaces = collectRepositorySurfaces();
  const reads = surfaces.filter(({ route }) => route.endsWith('/pilot-terms/latest'));
  assert.deepEqual(reads.map(({ file, kind, route }) => ({ file, kind, route })), [{
    file: 'backend/src/modules/staff-operations/staff-revenue.controller.ts',
    kind: 'HTTP_READ',
    route: 'GET staff/revenue/organizations/:organizationId/pilot-terms/latest',
  }]);
});

test('new or removed staff support writes require explicit allowlist review', () => {
  const surfaces = collectRepositorySurfaces();
  const extra = collectSurfacesFromSource(
    'backend/src/modules/staff-operations/staff-support-sessions.controller.ts',
    `@Controller('staff/support-sessions') class StaffSupportSessionsController {
       @Patch(':sessionId/organizations/:organizationId/admin') admin() {}
     }`,
  );
  assert.throws(() => assertSupportWriteAllowlist([...surfaces, ...extra]), /allowlist changed/);
  assert.throws(() => assertSupportWriteAllowlist(surfaces.filter(({ id }) =>
    id !== APPROVED_SUPPORT_WRITE_IDS[0])), /allowlist changed/);
});

test('workspace and production staff support flags must stay fail-closed', () => {
  const vite = 'assertStaffBuildPolicy({ mode, env, command });';
  const env = 'TROVAN_SUPPORT_WRITES_ENABLED=false\n';
  assert.doesNotThrow(() => assertStaffWorkspaceFailClosed('workspaceAccessEnabled: false', vite, env));
  assert.throws(() => assertStaffWorkspaceFailClosed('workspaceAccessEnabled: true', vite, env), /workspace access/);
  assert.throws(() => assertStaffWorkspaceFailClosed('workspaceAccessEnabled: false', vite,
    'TROVAN_SUPPORT_WRITES_ENABLED=true'), /default support writes off/);
  assert.throws(() => assertStaffWorkspaceFailClosed('workspaceAccessEnabled: false', '', env), /production staff build/);
  assert.throws(() => assertStaffWorkspaceFailClosed('workspaceAccessEnabled: false',
    'assertStaffBuildPolicy({ mode, env });', env), /production staff build/);
});

test('backend support session entry and data reads require an explicit default-off gate', () => {
  const service = `class StaffSupportSessionsService {
    private assertSupportReadsEnabled() {
      if (this.config.get<string>('TROVAN_SUPPORT_READS_ENABLED') !== 'true') {
        throw new ForbiddenException('Support access is disabled');
      }
    }
    async start() { this.assertSupportReadsEnabled(); }
    private async authorizeSupportAccess() { this.assertSupportReadsEnabled(); }
  }`;
  const env = 'TROVAN_SUPPORT_READS_ENABLED=false\n';
  const render = `services:\n  - name: trovan-backend\n    envVars:\n      - key: TROVAN_SUPPORT_READS_ENABLED\n        value: "false"\n`;
  assert.doesNotThrow(() => assertSupportBackendReadGate(service, env, render));
  assert.throws(() => assertSupportBackendReadGate(service.replace(
    'async start() { this.assertSupportReadsEnabled(); }', 'async start() {}'), env, render),
  /start must check/);
  assert.throws(() => assertSupportBackendReadGate(service, 'TROVAN_SUPPORT_READS_ENABLED=true', render),
    /default support reads off/);
  assert.throws(() => assertSupportBackendReadGate(service, env, render.replace('value: "false"', 'value: "true"')),
    /Render backend must default/);
});

test('staff support controller requires operator guard and no-store responses', () => {
  const safe = `@Controller('staff/support-sessions')
    @UseGuards(PlatformOperatorGuard)
    class StaffSupportSessionsController {
      @Get() @Header('Cache-Control', 'no-store') read() {}
    }`;
  assert.doesNotThrow(() => assertSupportControllerBoundary(safe));
  assert.throws(() => assertSupportControllerBoundary(safe.replace('@UseGuards(PlatformOperatorGuard)', '')),
    /platform operator guard/);
  assert.throws(() => assertSupportControllerBoundary(safe.replace("@Header('Cache-Control', 'no-store')", '')),
    /no-store/);
});

test('every allowed customer-data support mutation first checks the backend kill switch', () => {
  const source = `class StaffSupportSessionsService {
    ${['correctCustomerContact', 'acknowledgeException', 'assignInitialRouteDriver',
      'renameCustomer', 'renameJobCustomer'].map((name) =>
    `async ${name}() { if (this.config.get<string>('TROVAN_SUPPORT_WRITES_ENABLED') !== 'true') {
      throw new ForbiddenException('Support writes are disabled'); } }`).join('\n')}
  }`;
  assert.doesNotThrow(() => assertSupportMutationsGuarded(source));
  assert.throws(() => assertSupportMutationsGuarded(source.replace(
    "if (this.config.get<string>('TROVAN_SUPPORT_WRITES_ENABLED') !== 'true')", 'if (false)')),
  /must first reject disabled writes/);
});

test('immutable-SHA promotion checks the staff support surface before deploying', () => {
  const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  const check = workflow.indexOf('npm run release:verify-staff-support-surfaces');
  const deploy = workflow.indexOf('Deploy Render services at exact SHA');
  assert.ok(check > 0 && deploy > check);
});
