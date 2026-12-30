import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { load } from 'js-yaml';
import ts from 'typescript';
import { assertStaffBuildPolicy } from './staff-build-policy.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const backendSourceRoot = join(root, 'backend/src');
const httpWrites = new Set(['Post', 'Put', 'Patch', 'Delete', 'All', 'RequestMapping']);
const httpReads = new Set(['Get', 'Head', 'Options', 'Sse']);
const background = new Set(['Cron', 'Interval', 'Timeout', 'Process', 'OnEvent', 'EventPattern', 'MessagePattern']);
const fileParams = new Set(['UploadedFile', 'UploadedFiles']);

// Update only after examining the full `--inventory` diff and downstream
// effects of every added or removed entry. This is an inventory change alarm,
// not a claim that these endpoints are safe for staff impersonation.
// I02 adds only GET/PATCH marketing-leads/website/:id with PlatformOperatorGuard;
// no customer-support impersonation surface or allowlisted write changes.
// Verified additions: customer cargo profiles (read/approve) and job cargo
// confirmation. None grant staff support-session access to these operations.
// Job signature choices are tenant-scoped owner/admin/dispatcher writes only.
// The staff support write allowlist remains unchanged.
// Proof retry adds only an actor-, fleet- and stop-scoped receipt GET (status and
// proof ID). It is not a Staff workspace action and adds no write permission.
// Customer access probe: authenticated GET, no content or session refresh.
// No additional Staff privileges or writes.
export const INVENTORIED_SURFACE_SHA256 = '43e3f08bb56805af1efff05b577df852b6f36fc3a6ea7577afae888fb40e97cc';

export const APPROVED_SUPPORT_WRITE_IDS = [
  'HTTP_WRITE|backend/src/modules/staff-operations/staff-support-sessions.controller.ts|StaffSupportSessionsController.start|POST staff/support-sessions',
  'HTTP_WRITE|backend/src/modules/staff-operations/staff-support-sessions.controller.ts|StaffSupportSessionsController.correctCustomerContact|PATCH staff/support-sessions/:sessionId/organizations/:organizationId/customers/:customerId/contact',
  'HTTP_WRITE|backend/src/modules/staff-operations/staff-support-sessions.controller.ts|StaffSupportSessionsController.acknowledgeException|PATCH staff/support-sessions/:sessionId/organizations/:organizationId/exceptions/:exceptionId/acknowledge',
  'HTTP_WRITE|backend/src/modules/staff-operations/staff-support-sessions.controller.ts|StaffSupportSessionsController.assignInitialRouteDriver|PATCH staff/support-sessions/:sessionId/organizations/:organizationId/routes/:routeId/driver',
  'HTTP_WRITE|backend/src/modules/staff-operations/staff-support-sessions.controller.ts|StaffSupportSessionsController.renameCustomer|PATCH staff/support-sessions/:sessionId/organizations/:organizationId/customers/:customerId/name',
  'HTTP_WRITE|backend/src/modules/staff-operations/staff-support-sessions.controller.ts|StaffSupportSessionsController.renameJobCustomer|PATCH staff/support-sessions/:sessionId/organizations/:organizationId/jobs/:jobId/customer-name',
  'HTTP_WRITE|backend/src/modules/staff-operations/staff-support-sessions.controller.ts|StaffSupportSessionsController.end|DELETE staff/support-sessions/:sessionId',
].sort();
const supportMutationMethods = new Set([
  'correctCustomerContact', 'acknowledgeException', 'assignInitialRouteDriver',
  'renameCustomer', 'renameJobCustomer',
]);

function decoratorCall(decorator) {
  const expression = decorator.expression;
  const call = ts.isCallExpression(expression) ? expression : null;
  const callee = call ? call.expression : expression;
  const name = ts.isIdentifier(callee) ? callee.text :
    ts.isPropertyAccessExpression(callee) ? callee.name.text : null;
  return { name, args: call?.arguments ?? [] };
}

function argumentLabel(argument) {
  if (!argument) return '';
  return ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument)
    ? argument.text : `<dynamic:${argument.getText()}>`;
}

function decorators(node) {
  return ts.canHaveDecorators(node) ? ts.getDecorators(node) ?? [] : [];
}

function className(node) {
  return node.name?.text ?? '<anonymous>';
}

function routePath(prefix, suffix) {
  return [prefix, suffix].filter(Boolean).join('/').replace(/\/+/g, '/');
}

export function collectSurfacesFromSource(file, source) {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  if (parsed.parseDiagnostics.length) {
    throw new Error(`Cannot parse ${file}: ${parsed.parseDiagnostics[0].messageText}`);
  }
  const surfaces = [];
  for (const statement of parsed.statements) {
    if (!ts.isClassDeclaration(statement)) continue;
    const controller = decorators(statement).map(decoratorCall).find(({ name }) => name === 'Controller');
    const prefix = argumentLabel(controller?.args[0]);
    for (const member of statement.members) {
      if (!ts.isMethodDeclaration(member)) continue;
      const owner = `${className(statement)}.${member.name.getText(parsed)}`;
      const methodDecorators = decorators(member).map(decoratorCall);
      const location = parsed.getLineAndCharacterOfPosition(member.getStart(parsed)).line + 1;
      const add = (kind, route) => {
        surfaces.push({ kind, file, owner, route, line: location,
          id: `${kind}|${file}|${owner}|${route}` });
      };
      for (const { name, args } of methodDecorators) {
        if (httpWrites.has(name)) add('HTTP_WRITE', `${name.toUpperCase()} ${routePath(prefix, argumentLabel(args[0]))}`);
        if (httpReads.has(name)) add('HTTP_READ', `${name.toUpperCase()} ${routePath(prefix, argumentLabel(args[0]))}`);
        if (name === 'Mutation') add('GRAPHQL_MUTATION', owner);
        if (name === 'Query' || name === 'Subscription') add('GRAPHQL_READ', owner);
        if (name === 'SubscribeMessage') add('SOCKET_MESSAGE', argumentLabel(args[0]));
        if (background.has(name)) add('BACKGROUND', `${name}:${argumentLabel(args[0])}`);
      }
      const fileDecorated = member.parameters.some((param) =>
        decorators(param).map(decoratorCall).some(({ name }) => fileParams.has(name)));
      const fileInterceptor = methodDecorators.some(({ name, args }) =>
        name === 'UseInterceptors' && args.some((arg) => /\b(?:File|Files|AnyFiles)Interceptor\s*\(/.test(arg.getText(parsed))));
      if (fileDecorated || fileInterceptor) add('FILE_UPLOAD', owner);
    }
  }
  return surfaces;
}

function sourceFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.isFile() && entry.name.endsWith('.ts') &&
      !/\.(?:spec|test|d)\.ts$/.test(entry.name) ? [path] : [];
  });
}

export function collectRepositorySurfaces() {
  return sourceFiles(backendSourceRoot).flatMap((path) => {
    const file = relative(root, path).replaceAll('\\', '/');
    return collectSurfacesFromSource(file, readFileSync(path, 'utf8'));
  }).sort((a, b) => a.id.localeCompare(b.id));
}

export function surfaceDigest(surfaces) {
  return createHash('sha256').update(surfaces.map(({ id }) => id).sort().join('\n')).digest('hex');
}

export function assertSupportWriteAllowlist(surfaces) {
  const actual = surfaces.filter(({ file, kind }) => kind === 'HTTP_WRITE' &&
    file === 'backend/src/modules/staff-operations/staff-support-sessions.controller.ts')
    .map(({ id }) => id).sort();
  if (JSON.stringify(actual) !== JSON.stringify(APPROVED_SUPPORT_WRITE_IDS)) {
    throw new Error(`Staff support write allowlist changed. Review all new writes before enabling:\n${actual.join('\n')}`);
  }
}

export function assertStaffWorkspaceFailClosed(serviceSource, staffViteSource, envExample) {
  if (!/workspaceAccessEnabled:\s*false\b/.test(serviceSource)) {
    throw new Error('Full staff workspace access must remain disabled');
  }
  if (!/^TROVAN_SUPPORT_WRITES_ENABLED=false\s*$/m.test(envExample)) {
    throw new Error('The backend example must default support writes off');
  }
  if (!staffViteSource.includes('assertStaffBuildPolicy({ mode, env, command })')) {
    throw new Error('The production staff build must enforce the shared support policy');
  }
  for (const [flag, expected] of [
    ['VITE_STAFF_SUPPORT_UI_ENABLED', /support UI/i],
    ['VITE_STAFF_SUPPORT_WRITES_UI_ENABLED', /support writes/i],
    ['VITE_STAFF_WORKSPACE_FIXTURE', /cannot be built/i],
  ]) {
    try {
      assertStaffBuildPolicy({ mode: 'production', command: 'build', env: {
        VITE_REST_API_URL: 'https://example.test', [flag]: 'true',
      } });
    } catch (error) {
      if (error instanceof Error && expected.test(error.message)) continue;
    }
    throw new Error(`${flag} must remain blocked in the production staff build`);
  }
}

export function assertSupportBackendReadGate(serviceSource, envExample, renderSource) {
  if (!/^TROVAN_SUPPORT_READS_ENABLED=false\s*$/m.test(envExample)) {
    throw new Error('The backend example must default support reads off');
  }
  const blueprint = load(renderSource);
  const backend = blueprint?.services?.find((service) => service.name === 'trovan-backend');
  if (!backend?.envVars?.some((variable) => variable.key === 'TROVAN_SUPPORT_READS_ENABLED' &&
    variable.value === 'false')) {
    throw new Error('The Render backend must default support reads off');
  }
  const parsed = ts.createSourceFile('staff-support-sessions.service.ts', serviceSource,
    ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const service = parsed.statements.find((statement) => ts.isClassDeclaration(statement) &&
    statement.name?.text === 'StaffSupportSessionsService');
  if (!service) throw new Error('Staff support service is missing');
  const method = (name) => service.members.find((member) => ts.isMethodDeclaration(member) &&
    member.name.getText(parsed) === name);
  const guard = method('assertSupportReadsEnabled');
  const first = guard?.body?.statements[0];
  if (!first || !ts.isIfStatement(first) ||
    !/TROVAN_SUPPORT_READS_ENABLED/.test(first.expression.getText(parsed)) ||
    !/!==\s*'true'/.test(first.expression.getText(parsed)) ||
    !/throw new ForbiddenException\('Support access is disabled'\)/.test(first.thenStatement.getText(parsed))) {
    throw new Error('Backend support reads must fail closed behind their own flag');
  }
  for (const name of ['start', 'authorizeSupportAccess']) {
    const firstStatement = method(name)?.body?.statements[0];
    if (!firstStatement || !ts.isExpressionStatement(firstStatement) ||
      firstStatement.expression.getText(parsed) !== 'this.assertSupportReadsEnabled()') {
      throw new Error(`Backend support ${name} must check the read gate first`);
    }
  }
}

export function assertSupportControllerBoundary(controllerSource) {
  const parsed = ts.createSourceFile('staff-support-sessions.controller.ts', controllerSource,
    ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const controller = parsed.statements.find((statement) =>
    ts.isClassDeclaration(statement) && statement.name?.text === 'StaffSupportSessionsController');
  if (!controller || !decorators(controller).map(decoratorCall).some(({ name, args }) =>
    name === 'UseGuards' && args.some((arg) => arg.getText(parsed) === 'PlatformOperatorGuard'))) {
    throw new Error('Staff support controller must keep the platform operator guard');
  }
  for (const member of controller.members) {
    if (!ts.isMethodDeclaration(member)) continue;
    const named = decorators(member).map(decoratorCall);
    if (!named.some(({ name, args }) => name === 'Header' &&
      argumentLabel(args[0]) === 'Cache-Control' && argumentLabel(args[1]) === 'no-store')) {
      throw new Error(`Staff support response ${member.name.getText(parsed)} must be no-store`);
    }
  }
}

export function assertSupportMutationsGuarded(serviceSource) {
  const parsed = ts.createSourceFile('staff-support-sessions.service.ts', serviceSource,
    ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const service = parsed.statements.find((statement) =>
    ts.isClassDeclaration(statement) && statement.name?.text === 'StaffSupportSessionsService');
  if (!service) throw new Error('Staff support service is missing');
  for (const name of supportMutationMethods) {
    const method = service.members.find((member) =>
      ts.isMethodDeclaration(member) && member.name.getText(parsed) === name);
    const first = method?.body?.statements[0];
    if (!first || !ts.isIfStatement(first) ||
      !/TROVAN_SUPPORT_WRITES_ENABLED/.test(first.expression.getText(parsed)) ||
      !/!==\s*'true'/.test(first.expression.getText(parsed)) ||
      !/throw new ForbiddenException\('Support writes are disabled'\)/.test(first.thenStatement.getText(parsed))) {
      throw new Error(`Staff support mutation ${name} must first reject disabled writes`);
    }
  }
}

export function verifyRepositorySurfaceContract() {
  const surfaces = collectRepositorySurfaces();
  assertSupportWriteAllowlist(surfaces);
  const serviceSource = readFileSync(join(root,
    'backend/src/modules/staff-operations/staff-support-sessions.service.ts'), 'utf8');
  assertStaffWorkspaceFailClosed(
    serviceSource,
    readFileSync(join(root, 'frontend/vite.staff.config.ts'), 'utf8'),
    readFileSync(join(root, 'backend/.env.example'), 'utf8'),
  );
  assertSupportBackendReadGate(serviceSource,
    readFileSync(join(root, 'backend/.env.example'), 'utf8'),
    readFileSync(join(root, 'render.yaml'), 'utf8'));
  assertSupportControllerBoundary(readFileSync(join(root,
    'backend/src/modules/staff-operations/staff-support-sessions.controller.ts'), 'utf8'));
  assertSupportMutationsGuarded(serviceSource);
  const digest = surfaceDigest(surfaces);
  if (digest !== INVENTORIED_SURFACE_SHA256) {
    throw new Error(`Staff support surface inventory changed: ${digest}. Run --inventory and review the diff; do not update the digest blindly.`);
  }
  return surfaces;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const surfaces = process.argv.includes('--inventory') ? collectRepositorySurfaces() : verifyRepositorySurfaceContract();
  if (process.argv.includes('--inventory')) {
    for (const { id, line } of surfaces) process.stdout.write(`${id} @${line}\n`);
  }
  process.stdout.write(`Surfaces: ${surfaces.length}; SHA-256: ${surfaceDigest(surfaces)}\n`);
}
