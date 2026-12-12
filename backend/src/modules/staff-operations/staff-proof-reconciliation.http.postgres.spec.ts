import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const url = process.env.TROVAN6_TEST_DATABASE_URL;

describe.skipIf(!url)('staff proof settlement HTTP boundary with isolated PostgreSQL', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (path: string) => require(join(process.cwd(), 'dist/backend/src', path));
  const schema = `trovan6_proof_cleanup_http_${randomUUID().replace(/-/g, '')}`;
  const secret = 'synthetic-staff-proof-http-secret-not-for-deployment';
  const signer = new JwtService({ secret });
  const settings: Record<string, string> = {
    JWT_SECRET: secret,
    TROVAN_OPERATOR_WORKOS_USER_IDS: 'user_synthetic_proof_staff',
    TROVAN_PROOF_CLEANUP_WORKOS_USER_IDS: 'user_synthetic_proof_staff',
    TROVAN_PROOF_RECONCILIATION_ENABLED: 'true',
  };
  const config = { get: (key: string, fallback?: unknown) => settings[key] ?? fallback };
  let db: DataSource;
  let app: INestApplication;
  let Organization: any; let User: any; let Membership: any; let Session: any;
  let Intent: any; let Proof: any; let Log: any; let Revocation: any; let Access: any;
  let customer: any;
  let staffToken: string;
  let customerToken: string;
  const checkProofObjectPresence = vi.fn(async () => 'absent');
  const deleteProofFile = vi.fn();

  async function identity(organizationId: string, externalId: string) {
    const user = await db.getRepository(User).save({ email: `${randomUUID()}@example.test`,
      displayName: 'Synthetic identity', authProvider: 'workos', externalId });
    await db.getRepository(Membership).save({ userId: user.id, organizationId,
      role: 'OWNER', roles: ['OWNER'] });
    const session = await db.getRepository(Session).save({ userId: user.id, organizationId,
      email: user.email, authProvider: 'workos', providerSessionId: `session_${randomUUID()}`,
      roles: ['OWNER'] });
    return signer.sign({ sub: user.id, email: user.email, sid: session.id, organizationId,
      roles: ['OWNER'], authProvider: 'workos',
      authAudience: organizationId === settings.TROVAN_OPERATOR_ORGANIZATION_ID ? 'staff' : 'customer' }, { expiresIn: '1h' });
  }

  beforeAll(async () => {
    const target = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) ||
      !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname)) {
      throw new Error('Use an isolated local trovan6_audit_* database only');
    }
    Organization = compiled('modules/organizations/entities/organization.entity.js').Organization;
    User = compiled('modules/organizations/entities/app-user.entity.js').AppUser;
    Membership = compiled('modules/organizations/entities/organization-membership.entity.js').OrganizationMembership;
    Session = compiled('modules/auth/entities/auth-session.entity.js').AuthSession;
    Intent = compiled('modules/dispatch/entities/proof-upload-intent.entity.js').ProofUploadIntent;
    Proof = compiled('modules/dispatch/entities/proof-artifact.entity.js').ProofArtifact;
    Log = compiled('common/audit/audit-log.entity.js').AuditLog;
    Revocation = compiled('modules/auth/entities/workos-revocation.entity.js').WorkosRevocation;
    Access = compiled('modules/organizations/entities/organization-service-access.entity.js').OrganizationServiceAccess;
    db = await new DataSource({ type: 'postgres', url, schema,
      entities: [Organization, User, Membership, Session, Intent, Proof, Log, Revocation, Access] }).initialize();
    await db.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    await db.synchronize();
    const internal = await db.getRepository(Organization).save({ name: 'Synthetic Trovan internal', slug: randomUUID() });
    settings.TROVAN_OPERATOR_ORGANIZATION_ID = internal.id;
    customer = await db.getRepository(Organization).save({ name: 'Synthetic customer', slug: randomUUID() });
    staffToken = await identity(internal.id, 'user_synthetic_proof_staff');
    customerToken = await identity(customer.id, 'user_synthetic_customer');

    const JwtStrategy = compiled('modules/auth/strategies/jwt.strategy.js').JwtStrategy;
    const JwtAuthGuard = compiled('common/guards/jwt-auth.guard.js').JwtAuthGuard;
    const OperatorGuard = compiled('modules/marketing-leads/platform-operator.guard.js').PlatformOperatorGuard;
    const Controller = compiled('modules/staff-operations/staff-proof-reconciliation.controller.js').StaffProofReconciliationController;
    const Service = compiled('modules/staff-operations/staff-proof-reconciliation.service.js').StaffProofReconciliationService;
    const module = await Test.createTestingModule({
      controllers: [Controller],
      providers: [
        OperatorGuard,
        { provide: ConfigService, useValue: config },
        { provide: getRepositoryToken(User), useValue: db.getRepository(User) },
        { provide: Service, useValue: new Service(db, config,
          { checkProofObjectPresence, deleteProofFile }) },
        { provide: JwtStrategy, useFactory: () => new JwtStrategy(config, db.getRepository(Session)) },
        { provide: APP_GUARD, useFactory: (reflector: Reflector) => new JwtAuthGuard(reflector), inject: [Reflector] },
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  });

  afterAll(async () => {
    if (app) await app.close();
    if (db?.isInitialized) await db.destroy();
  });

  async function pending() {
    const stopId = randomUUID();
    const key = `${customer.id}/${stopId}/123-12345678-1234-1234-1234-123456789abc-proof.pdf`;
    const uri = `local-proof://${key}`;
    const intent = await db.getRepository(Intent).save({ organizationId: customer.id,
      routeRunStopId: stopId, storageUri: uri, storageKey: key, storageProvider: 'local',
      storageBucket: null, status: 'pending', proofId: null, settledAt: null });
    await db.query(`UPDATE "${schema}"."proof_upload_intents"
      SET created_at = CURRENT_TIMESTAMP - INTERVAL '2 hours' WHERE id = $1`, [intent.id]);
    return { intent, uri };
  }

  const payload = (uri: string) => ({ expectedUriSha256: createHash('sha256').update(uri).digest('hex'),
    expectedPresence: 'absent', reason: 'Reviewed the exact unreferenced proof object after an upload timeout' });

  it('denies customer and unauthenticated sessions, then allows only the approved staff identity', async () => {
    const { intent, uri } = await pending();
    const path = `/api/staff/proof-upload-intents/${intent.id}/settle`;
    const server = app.getHttpServer();
    await request(server).post(path).send(payload(uri)).expect(401);
    await request(server).post(path).auth(customerToken, { type: 'bearer' })
      .send(payload(uri)).expect(403);
    expect(checkProofObjectPresence).not.toHaveBeenCalled();
    expect(deleteProofFile).not.toHaveBeenCalled();

    settings.TROVAN_PROOF_CLEANUP_WORKOS_USER_IDS = '';
    try {
      await request(server).post(path).auth(staffToken, { type: 'bearer' })
        .send(payload(uri)).expect(403);
    } finally { settings.TROVAN_PROOF_CLEANUP_WORKOS_USER_IDS = 'user_synthetic_proof_staff'; }
    settings.TROVAN_PROOF_RECONCILIATION_ENABLED = 'false';
    try {
      await request(server).post(path).auth(staffToken, { type: 'bearer' })
        .send(payload(uri)).expect(403);
    } finally { settings.TROVAN_PROOF_RECONCILIATION_ENABLED = 'true'; }

    await request(server).post(path).auth(staffToken, { type: 'bearer' })
      .send({ ...payload(uri), extra: 'not allowed' }).expect(400);
    await request(server).post(path).auth(staffToken, { type: 'bearer' })
      .send({ ...payload(uri), reason: 'Reviewed proof object with a forbidden \u0000 control character' }).expect(400);
    await request(server).post(path).auth(staffToken, { type: 'bearer' })
      .send({ ...payload(uri), expectedUriSha256: '0'.repeat(64) }).expect(409);
    expect(checkProofObjectPresence).not.toHaveBeenCalled();
    const result = await request(server).post(path).auth(staffToken, { type: 'bearer' })
      .send(payload(uri)).expect(201);
    expect(result.headers['cache-control']).toBe('no-store');
    expect(result.body).toMatchObject({ attemptId: intent.id, status: 'cleaned', deleted: false });
    expect(checkProofObjectPresence).toHaveBeenCalledTimes(1);
    expect(deleteProofFile).not.toHaveBeenCalled();
    expect(await db.getRepository(Log).countBy({ entityId: intent.id, action: 'proof-upload-intent.settle' })).toBe(1);
    expect(await db.getRepository(Log).countBy({ entityId: intent.id,
      action: 'proof-upload-intent.settle_attempt' })).toBe(2);
    await request(server).post(path).auth(staffToken, { type: 'bearer' })
      .send(payload(uri)).expect(409);
    expect(checkProofObjectPresence).toHaveBeenCalledTimes(1);
  });
});
