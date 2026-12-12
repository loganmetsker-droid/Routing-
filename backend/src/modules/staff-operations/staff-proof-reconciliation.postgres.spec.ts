import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const url = process.env.TROVAN6_TEST_DATABASE_URL;

describe.skipIf(!url)('staff proof cleanup with isolated PostgreSQL and local storage', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (path: string) => require(join(process.cwd(), 'dist/backend/src', path));
  const schema = `trovan6_proof_cleanup_${randomUUID().replace(/-/g, '')}`;
  const settings: Record<string, string> = {
    TROVAN_PROOF_RECONCILIATION_ENABLED: 'true',
    TROVAN_OPERATOR_WORKOS_USER_IDS: 'user_synthetic_proof_operator',
    TROVAN_PROOF_CLEANUP_WORKOS_USER_IDS: 'user_synthetic_proof_operator',
  };
  const config = { get: (key: string) => settings[key] };
  let db: DataSource;
  let root: string;
  let Organization: any; let User: any; let Session: any; let Revocation: any;
  let Intent: any; let Proof: any; let Log: any;
  let Storage: any; let Service: any; let storage: any; let service: any;
  let actor: { userId: string; organizationId: string; sessionId: string };
  let customer: any;
  let entities: any[];

  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const dto = (uri: string, expectedPresence: 'present' | 'absent') => ({
    expectedUriSha256: hash(uri), expectedPresence,
    reason: 'Reviewed exact unreferenced proof object after the upload timed out',
  });

  beforeAll(async () => {
    const target = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) ||
      !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname)) {
      throw new Error('Use an isolated local trovan6_audit_* database only');
    }
    root = await mkdtemp(join(tmpdir(), 'trovan-proof-settlement-'));
    vi.stubEnv('STORAGE_MODE', 'local');
    vi.stubEnv('PROOF_STORAGE_DIR', root);
    Organization = compiled('modules/organizations/entities/organization.entity.js').Organization;
    User = compiled('modules/organizations/entities/app-user.entity.js').AppUser;
    Session = compiled('modules/auth/entities/auth-session.entity.js').AuthSession;
    Revocation = compiled('modules/auth/entities/workos-revocation.entity.js').WorkosRevocation;
    Intent = compiled('modules/dispatch/entities/proof-upload-intent.entity.js').ProofUploadIntent;
    Proof = compiled('modules/dispatch/entities/proof-artifact.entity.js').ProofArtifact;
    Log = compiled('common/audit/audit-log.entity.js').AuditLog;
    Storage = compiled('modules/dispatch/services/proof-storage.service.js').ProofStorageService;
    Service = compiled('modules/staff-operations/staff-proof-reconciliation.service.js').StaffProofReconciliationService;
    entities = [Organization, User, Session, Revocation, Intent, Proof, Log];
    db = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    await db.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    await db.synchronize();
    const internal = await db.getRepository(Organization).save({ name: 'Synthetic Trovan internal', slug: randomUUID() });
    customer = await db.getRepository(Organization).save({ name: 'Synthetic customer', slug: randomUUID() });
    settings.TROVAN_OPERATOR_ORGANIZATION_ID = internal.id;
    const user = await db.getRepository(User).save({ email: `${randomUUID()}@example.test`,
      displayName: 'Synthetic operator', authProvider: 'workos', externalId: 'user_synthetic_proof_operator' });
    const session = await db.getRepository(Session).save({ userId: user.id, organizationId: internal.id,
      email: user.email, authProvider: 'workos', providerSessionId: `session_${randomUUID()}`,
      roles: ['OWNER'] });
    actor = { userId: user.id, organizationId: internal.id, sessionId: session.id };
    storage = new Storage();
    service = new Service(db, config, storage);
  });

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
    vi.unstubAllEnvs();
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function pending(putObject: boolean, minutesOld = 120) {
    const stopId = randomUUID();
    const input = { organizationId: customer.id, routeRunStopId: stopId,
      type: 'DOCUMENT' as const, originalName: 'synthetic-receipt.pdf', mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-synthetic-proof') };
    const planned = storage.planProofFile(input);
    if (putObject) await storage.saveProofFile(input, planned);
    const row = await db.getRepository(Intent).save({ organizationId: customer.id, routeRunStopId: stopId,
      storageUri: planned.uri, storageKey: planned.metadata.storageKey,
      storageProvider: 'local', storageBucket: null, status: 'pending', proofId: null, settledAt: null });
    if (minutesOld) {
      await db.query(`UPDATE "${schema}"."proof_upload_intents"
        SET created_at = CURRENT_TIMESTAMP - ($1 * INTERVAL '1 minute') WHERE id = $2`, [minutesOld, row.id]);
    }
    return { intent: await db.getRepository(Intent).findOneByOrFail({ id: row.id }), planned,
      scope: { organizationId: customer.id, routeRunStopId: stopId } };
  }

  async function separateStaffSession() {
    const base = await db.getRepository(Session).findOneByOrFail({ id: actor.sessionId });
    return db.getRepository(Session).save({ userId: actor.userId, organizationId: actor.organizationId,
      email: base.email, authProvider: 'workos', providerSessionId: `session_${randomUUID()}`,
      roles: ['OWNER'] });
  }

  it('deletes only an old unreferenced owned object and atomically records staff audit', async () => {
    const { intent, planned, scope } = await pending(true);
    const result = await service.settle(intent.id, actor, dto(planned.uri, 'present'), 'synthetic-request-id');
    expect(result).toMatchObject({ attemptId: intent.id, status: 'cleaned', deleted: true,
      providerObjectPresence: 'absent' });
    expect(await storage.checkProofObjectPresence(planned, scope)).toBe('absent');
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    try {
      expect(await fresh.getRepository(Intent).findOneByOrFail({ id: intent.id }))
        .toMatchObject({ status: 'cleaned', proofId: null, settledAt: expect.any(Date) });
      const audit = await fresh.getRepository(Log).findOneByOrFail({
        entityId: intent.id, action: 'proof-upload-intent.settle',
      });
      expect(audit).toMatchObject({ actorId: actor.userId, organizationId: customer.id,
        newValue: { deleted: true, providerPresence: 'absent', requestId: 'synthetic-request-id' } });
      const attempt = await fresh.getRepository(Log).findOneByOrFail({
        entityId: intent.id, action: 'proof-upload-intent.settle_attempt',
      });
      expect(attempt).toMatchObject({ actorId: actor.userId, organizationId: customer.id,
        newValue: { expectedUriSha256: hash(planned.uri), expectedPresence: 'present',
          actorSessionId: actor.sessionId, requestId: 'synthetic-request-id' } });
      expect(audit.newValue.attemptAuditId).toBe(attempt.id);
      expect(JSON.stringify(audit)).not.toContain(planned.metadata.storageKey);
      expect(JSON.stringify(attempt)).not.toContain(planned.metadata.storageKey);
      expect(JSON.stringify(result)).not.toContain(planned.uri);
    } finally { await fresh.destroy(); }
  });

  it('denies cleanup when the originating staff login is revoked after the attempt audit', async () => {
    const { intent, planned, scope } = await pending(true);
    const session = await separateStaffSession();
    const raceActor = { ...actor, sessionId: session.id };
    let releaseAttempt!: () => void;
    const allowTransaction = new Promise<void>((resolve) => { releaseAttempt = resolve; });
    let signalAttempt!: () => void;
    const attemptCommitted = new Promise<void>((resolve) => { signalAttempt = resolve; });
    const gatedDb = new Proxy(db, {
      get(target, property) {
        if (property === 'getRepository') return (entity: any) => {
          const repository = target.getRepository(entity);
          if (entity !== Log) return repository;
          return new Proxy(repository, {
            get(logRepository, method) {
              if (method === 'save') return async (record: any) => {
                const result = await logRepository.save(record);
                if (record.action === 'proof-upload-intent.settle_attempt') {
                  signalAttempt();
                  await allowTransaction;
                }
                return result;
              };
              const value = Reflect.get(logRepository, method);
              return typeof value === 'function' ? value.bind(logRepository) : value;
            },
          });
        };
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const deleteSpy = vi.spyOn(storage, 'deleteProofFile');
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    let settlement: Promise<any> | undefined;
    try {
      settlement = new Service(gatedDb, config, storage)
        .settle(intent.id, raceActor, dto(planned.uri, 'present'));
      let timeout!: ReturnType<typeof setTimeout>;
      await Promise.race([attemptCommitted, new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Proof attempt audit did not commit')), 3000);
      })]);
      clearTimeout(timeout);
      expect(await fresh.getRepository(Log).countBy({ entityId: intent.id,
        action: 'proof-upload-intent.settle_attempt' })).toBe(1);
      await fresh.getRepository(Session).update({ id: session.id }, { revokedAt: new Date() });
      releaseAttempt();
      await expect(settlement).rejects.toThrow(/expired/);
      expect(deleteSpy).not.toHaveBeenCalled();
      expect(await storage.checkProofObjectPresence(planned, scope)).toBe('present');
      expect(await fresh.getRepository(Intent).findOneByOrFail({ id: intent.id }))
        .toMatchObject({ status: 'pending' });
      expect(await fresh.getRepository(Log).countBy({ entityId: intent.id,
        action: 'proof-upload-intent.settle' })).toBe(0);
    } finally {
      releaseAttempt();
      await settlement?.catch(() => undefined);
      await fresh.destroy();
      deleteSpy.mockRestore();
    }
  });

  it('denies a WorkOS provider revocation even before the local session row is updated', async () => {
    const { intent, planned, scope } = await pending(true);
    const session = await separateStaffSession();
    await db.getRepository(Revocation).save({ kind: 'session', subjectId: session.providerSessionId,
      eventId: `evt_${randomUUID()}`, occurredAt: new Date() });
    const deleteSpy = vi.spyOn(storage, 'deleteProofFile');
    try {
      await expect(service.settle(intent.id, { ...actor, sessionId: session.id },
        dto(planned.uri, 'present'))).rejects.toThrow(/expired/);
      expect(deleteSpy).not.toHaveBeenCalled();
      expect(await storage.checkProofObjectPresence(planned, scope)).toBe('present');
      expect(await db.getRepository(Intent).findOneByOrFail({ id: intent.id }))
        .toMatchObject({ status: 'pending' });
      expect(await db.getRepository(Log).countBy({ entityId: intent.id,
        action: 'proof-upload-intent.settle' })).toBe(0);
    } finally { deleteSpy.mockRestore(); }
  });

  it('makes revocation wait when cleanup has already begun its guarded provider check', async () => {
    const { intent, planned, scope } = await pending(true);
    const session = await separateStaffSession();
    let signalProvider!: () => void;
    const providerStarted = new Promise<void>((resolve) => { signalProvider = resolve; });
    let releaseProvider!: () => void;
    const providerGate = new Promise<void>((resolve) => { releaseProvider = resolve; });
    const gatedStorage = {
      checkProofObjectPresence: async (object: unknown, owner: unknown) => {
        signalProvider();
        await providerGate;
        return storage.checkProofObjectPresence(object, owner);
      },
      deleteProofFile: storage.deleteProofFile.bind(storage),
    };
    const fresh = await new DataSource({ type: 'postgres', url, schema, entities }).initialize();
    const writer = fresh.createQueryRunner();
    let cleanup: Promise<any> | undefined;
    let revocation: Promise<unknown> | undefined;
    try {
      cleanup = new Service(db, config, gatedStorage).settle(intent.id,
        { ...actor, sessionId: session.id }, dto(planned.uri, 'present'));
      let timeout!: ReturnType<typeof setTimeout>;
      await Promise.race([providerStarted, new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Cleanup did not reach provider check')), 3000);
      })]);
      clearTimeout(timeout);
      await writer.connect();
      const writerPid = Number((await writer.query('SELECT pg_backend_pid() AS pid'))[0].pid);
      revocation = writer.manager.getRepository(Session).update({ id: session.id }, { revokedAt: new Date() });
      let revocationSettled = false;
      void revocation.then(() => { revocationSettled = true; }, () => { revocationSettled = true; });
      let blockedByCleanup = false;
      const deadline = Date.now() + 3000;
      while (!revocationSettled && Date.now() < deadline) {
        const [{ blockers }] = await db.query('SELECT pg_blocking_pids($1::int) AS blockers', [writerPid]);
        if (blockers.length > 0) { blockedByCleanup = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(blockedByCleanup).toBe(true);
      releaseProvider();
      expect(await cleanup).toMatchObject({ status: 'cleaned', deleted: true });
      await revocation;
      expect(await storage.checkProofObjectPresence(planned, scope)).toBe('absent');
      expect(await fresh.getRepository(Session).findOneByOrFail({ id: session.id }))
        .toMatchObject({ revokedAt: expect.any(Date) });
    } finally {
      releaseProvider();
      await cleanup?.catch(() => undefined);
      await revocation?.catch(() => undefined);
      if (!writer.isReleased) await writer.release();
      await fresh.destroy();
    }
  });

  it('settles a confirmed absent object without calling delete', async () => {
    const { intent, planned, scope } = await pending(false);
    const deleteSpy = vi.spyOn(storage, 'deleteProofFile');
    try {
      expect(await service.settle(intent.id, actor, dto(planned.uri, 'absent')))
        .toMatchObject({ status: 'cleaned', deleted: false });
      expect(deleteSpy).not.toHaveBeenCalled();
      expect(await storage.checkProofObjectPresence(planned, scope)).toBe('absent');
    } finally { deleteSpy.mockRestore(); }
  });

  it('preserves a referenced object even when the reference has the wrong tenant', async () => {
    const { intent, planned, scope } = await pending(true);
    const foreign = await db.getRepository(Organization).save({ name: 'Synthetic other customer', slug: randomUUID() });
    await db.getRepository(Proof).save({ organizationId: foreign.id, routeRunStopId: randomUUID(),
      uri: planned.uri, type: 'DOCUMENT', metadata: {} });
    await expect(service.settle(intent.id, actor, dto(planned.uri, 'present')))
      .rejects.toThrow('database reference');
    expect(await storage.checkProofObjectPresence(planned, scope)).toBe('present');
    expect(await db.getRepository(Intent).findOneByOrFail({ id: intent.id })).toMatchObject({ status: 'pending' });
    expect(await db.getRepository(Log).countBy({ entityId: intent.id,
      action: 'proof-upload-intent.settle_attempt' })).toBe(1);
  });

  it('rejects a fresh intent, a wrong hash, and changed expected presence without deleting', async () => {
    const recent = await pending(true, 0);
    await expect(service.settle(recent.intent.id, actor, dto(recent.planned.uri, 'present')))
      .rejects.toThrow('too recent');
    const old = await pending(true);
    await expect(service.settle(old.intent.id, actor, { ...dto(old.planned.uri, 'present'),
      expectedUriSha256: '0'.repeat(64) })).rejects.toThrow('identity changed');
    await expect(service.settle(old.intent.id, actor, dto(old.planned.uri, 'absent')))
      .rejects.toThrow('presence changed');
    expect(await storage.checkProofObjectPresence(old.planned, old.scope)).toBe('present');
    expect(await db.getRepository(Intent).findOneByOrFail({ id: old.intent.id })).toMatchObject({ status: 'pending' });
  });

  it('retains pending state when ownership is invalid or the provider check is unavailable', async () => {
    const malformed = await pending(true);
    await db.getRepository(Intent).update({ id: malformed.intent.id }, {
      storageKey: `${randomUUID()}/${malformed.scope.routeRunStopId}/123-12345678-1234-1234-1234-123456789abc-other.pdf`,
    });
    await expect(service.settle(malformed.intent.id, actor, dto(malformed.planned.uri, 'present')))
      .rejects.toThrow('ownership requires investigation');
    expect(await storage.checkProofObjectPresence(malformed.planned, malformed.scope)).toBe('present');

    const unavailable = await pending(true);
    const checkProofObjectPresence = vi.fn(async () => { throw new Error('synthetic-private-storage-key'); });
    const deleteProofFile = vi.fn();
    await expect(new Service(db, config, { checkProofObjectPresence, deleteProofFile })
      .settle(unavailable.intent.id, actor, dto(unavailable.planned.uri, 'present')))
      .rejects.toThrow('Proof storage check is unavailable');
    expect(deleteProofFile).not.toHaveBeenCalled();
    expect(await db.getRepository(Intent).findOneByOrFail({ id: unavailable.intent.id }))
      .toMatchObject({ status: 'pending' });
    expect(await db.getRepository(Log).countBy({ entityId: unavailable.intent.id,
      action: 'proof-upload-intent.settle_attempt' })).toBe(1);
  });

  it('keeps an uncertain delete pending and permits a later reviewed absent settlement', async () => {
    const { intent, planned, scope } = await pending(true);
    const uncertainStorage = { checkProofObjectPresence: storage.checkProofObjectPresence.bind(storage),
      deleteProofFile: async (object: unknown, owner: unknown) => {
        await storage.deleteProofFile(object, owner);
        throw new Error('Synthetic lost provider response');
      } };
    await expect(new Service(db, config, uncertainStorage).settle(intent.id, actor, dto(planned.uri, 'present')))
      .rejects.toThrow('could not be confirmed');
    expect(await storage.checkProofObjectPresence(planned, scope)).toBe('absent');
    expect(await db.getRepository(Intent).findOneByOrFail({ id: intent.id })).toMatchObject({ status: 'pending' });
    expect(await db.getRepository(Log).countBy({ entityId: intent.id,
      action: 'proof-upload-intent.settle_attempt' })).toBe(1);
    expect(await service.settle(intent.id, actor, dto(planned.uri, 'absent')))
      .toMatchObject({ status: 'cleaned', deleted: false });
  });

  it('does not mark cleaned if the durable audit insert fails after deletion', async () => {
    const { intent, planned, scope } = await pending(true);
    await db.query(`CREATE OR REPLACE FUNCTION "${schema}".reject_proof_settlement() RETURNS trigger AS $$
      BEGIN IF NEW.entity_id = '${intent.id}' AND NEW.action = 'proof-upload-intent.settle'
        THEN RAISE EXCEPTION 'synthetic audit failure';
      END IF; RETURN NEW; END; $$ LANGUAGE plpgsql`);
    await db.query(`CREATE TRIGGER reject_proof_settlement BEFORE INSERT ON "${schema}"."audit_logs"
      FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_proof_settlement()`);
    try {
      await expect(service.settle(intent.id, actor, dto(planned.uri, 'present')))
        .rejects.toThrow('synthetic audit failure');
      expect(await storage.checkProofObjectPresence(planned, scope)).toBe('absent');
      expect(await db.getRepository(Intent).findOneByOrFail({ id: intent.id })).toMatchObject({ status: 'pending' });
      expect(await db.getRepository(Log).countBy({ entityId: intent.id,
        action: 'proof-upload-intent.settle_attempt' })).toBe(1);
    } finally {
      await db.query(`DROP TRIGGER reject_proof_settlement ON "${schema}"."audit_logs"`);
      await db.query(`DROP FUNCTION "${schema}".reject_proof_settlement()`);
    }
    expect(await service.settle(intent.id, actor, dto(planned.uri, 'absent')))
      .toMatchObject({ status: 'cleaned', deleted: false });
    expect(await db.getRepository(Log).countBy({ entityId: intent.id,
      action: 'proof-upload-intent.settle_attempt' })).toBe(2);
  });

  it('rejects NUL and other controls before an audit or provider action', async () => {
    const { intent, planned, scope } = await pending(true);
    const deleteSpy = vi.spyOn(storage, 'deleteProofFile');
    try {
      await expect(service.settle(intent.id, actor, { ...dto(planned.uri, 'present'),
        reason: 'Reviewed proof object with a forbidden \u0000 control character' }))
        .rejects.toThrow('reason');
      expect(deleteSpy).not.toHaveBeenCalled();
      expect(await storage.checkProofObjectPresence(planned, scope)).toBe('present');
      expect(await db.getRepository(Log).countBy({ entityId: intent.id })).toBe(0);
    } finally { deleteSpy.mockRestore(); }
  });

  it('never deletes if the durable attempt audit cannot commit', async () => {
    const { intent, planned, scope } = await pending(true);
    await db.query(`CREATE OR REPLACE FUNCTION "${schema}".reject_proof_attempt() RETURNS trigger AS $$
      BEGIN IF NEW.entity_id = '${intent.id}' AND NEW.action = 'proof-upload-intent.settle_attempt'
        THEN RAISE EXCEPTION 'synthetic attempt audit failure';
      END IF; RETURN NEW; END; $$ LANGUAGE plpgsql`);
    await db.query(`CREATE TRIGGER reject_proof_attempt BEFORE INSERT ON "${schema}"."audit_logs"
      FOR EACH ROW EXECUTE FUNCTION "${schema}".reject_proof_attempt()`);
    try {
      await expect(service.settle(intent.id, actor, dto(planned.uri, 'present')))
        .rejects.toThrow('synthetic attempt audit failure');
      expect(await storage.checkProofObjectPresence(planned, scope)).toBe('present');
      expect(await db.getRepository(Intent).findOneByOrFail({ id: intent.id })).toMatchObject({ status: 'pending' });
      expect(await db.getRepository(Log).countBy({ entityId: intent.id })).toBe(0);
    } finally {
      await db.query(`DROP TRIGGER reject_proof_attempt ON "${schema}"."audit_logs"`);
      await db.query(`DROP FUNCTION "${schema}".reject_proof_attempt()`);
    }
  });

  it('serializes competing operator settlements and never deletes twice', async () => {
    const { intent, planned, scope } = await pending(true);
    const deleteSpy = vi.spyOn(storage, 'deleteProofFile');
    try {
      const results = await Promise.allSettled([
        service.settle(intent.id, actor, dto(planned.uri, 'present')),
        service.settle(intent.id, actor, dto(planned.uri, 'present')),
      ]);
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
      expect(deleteSpy).toHaveBeenCalledTimes(1);
      expect(await storage.checkProofObjectPresence(planned, scope)).toBe('absent');
      expect(await db.getRepository(Log).countBy({ entityId: intent.id,
        action: 'proof-upload-intent.settle' })).toBe(1);
    } finally { deleteSpy.mockRestore(); }
  });
});
