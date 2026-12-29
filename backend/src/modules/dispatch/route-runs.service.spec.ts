import { RouteRunsService } from './route-runs.service';
import { confirmedTestJob, testCargoInputs } from '../../../test/fixtures/confirmed-cargo';
import { ServiceUnavailableException } from '@nestjs/common';
import { Route } from './entities/route.entity';
import { RouteAssignment } from './entities/route-assignment.entity';
import { RouteRunStop } from './entities/route-run-stop.entity';
import { StopEvent } from './entities/stop-event.entity';
import { DispatchException } from './entities/dispatch-exception.entity';
import { ProofArtifact } from './entities/proof-artifact.entity';
import { ProofUploadIntent } from './entities/proof-upload-intent.entity';
import { RouteRunMessage } from './entities/route-run-message.entity';
import { Organization } from '../organizations/entities/organization.entity';
import { OrganizationServiceAccess } from '../organizations/entities/organization-service-access.entity';
import { Driver } from '../drivers/entities/driver.entity';
import { Shift } from '../drivers/entities/shift.entity';
import { Vehicle } from '../vehicles/entities/vehicle.entity';
import { Job } from '../jobs/entities/job.entity';
import { JobStop } from '../jobs/entities/job-stop.entity';
import { TimedNoticeIneligibleError } from './services/public-tracking-lifetime.service';

describe('RouteRunsService', () => {
  const verifiedRouteData = {
    data_quality: 'live', optimization_status: 'optimized', is_fallback: false,
    planner_diagnostics: { provenance: { matrix_mode: 'road_network', fallback_used: false } },
  };

  function matchesWhere(item: Record<string, any>, where: Record<string, any>) {
    if (Array.isArray(where)) return where.some(part => matchesWhere(item,part));
    return Object.entries(where).every(([key, val]) => {
      if (Array.isArray((val as any)?._value)) return (val as any)._value.includes(item[key]);
      if ((val as any)?._type === 'lessThanOrEqual') {
        return new Date(item[key]).getTime() <= new Date((val as any)._value).getTime();
      }
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        return matchesWhere(item[key] || {}, val as Record<string, any>);
      }
      return item[key] === val;
    });
  }

  function createRepo(initial: any[] = []) {
    let items = [...initial];
    const transactionRepositories = new Map<any, any>();
    const repo = {
      transactionRepositories,
      create: (value: any) => ({ ...value, id: value.id || `id-${Math.random().toString(36).slice(2, 8)}`, createdAt: value.createdAt || new Date(), updatedAt: new Date() }),
      save: jest.fn(async (value: any) => {
        if (Array.isArray(value)) {
          value.forEach((entry) => {
            const index = items.findIndex((candidate) => candidate.id === entry.id);
            if (index >= 0) items[index] = { ...items[index], ...entry };
            else items.push(entry);
          });
          return value;
        }
        const index = items.findIndex((candidate) => candidate.id === value.id);
        if (index >= 0) items[index] = { ...items[index], ...value };
        else items.push(value);
        return value;
      }),
      update: jest.fn(async (where: any, value: any) => {
        const matching = items.filter((item) => matchesWhere(item, where));
        for (const item of matching) Object.assign(item, value);
        return { affected: matching.length };
      }),
      findOne: jest.fn(async ({ where }: any) =>
        items.find((item) => matchesWhere(item, where)) || null,
      ),
      find: jest.fn(async ({ where, order }: any = {}) => {
        let out = [...items];
        if (where) {
          out = out.filter((item) => matchesWhere(item, where));
        }
        if (order) {
          const [key, dir] = Object.entries(order)[0] as [string, any];
          out.sort((a, b) => String(a[key]).localeCompare(String(b[key])) * (dir === 'DESC' ? -1 : 1));
        }
        return out;
      }),
    } as any;
    repo.manager = {
      transaction: async (run: (manager: any) => Promise<any>) => run({
        getRepository: (entity: any) => {
          if (transactionRepositories.has(entity)) return transactionRepositories.get(entity);
          if (entity === Route) return repo;
          if (entity === Job) return createRepo([]);
          if (entity === Shift) return createRepo([]);
          if (entity === Driver) return {
            findOne: async ({ where }: any) => where.organizationId === 'org-1' && where.id === 'driver-1'
              ? { id: 'driver-1', organizationId: 'org-1', employmentStatus: 'active' }
              : null,
          };
          if (entity === Vehicle) return {
            findOne: async ({ where }: any) => where.organizationId === 'org-1' && where.id === 'vehicle-1'
              ? { id: 'vehicle-1', organizationId: 'org-1' }
              : null,
          };
          if (entity === Organization) return { findOne: async ({ where }: any) => ({ id: where.id }) };
          if (entity === OrganizationServiceAccess) return { findOne: async () => null };
          throw new Error(`Unexpected repository: ${entity?.name}`);
        },
      }),
    };
    return repo;
  }

  function wireStopTransactions(routes: any, stops: any, events: any, exceptions: any, proofs?: any) {
    routes.transactionRepositories.set(RouteRunStop, stops);
    routes.transactionRepositories.set(StopEvent, events);
    routes.transactionRepositories.set(DispatchException, exceptions);
    if (proofs) routes.transactionRepositories.set(ProofArtifact, proofs);
    routes.transactionRepositories.set(ProofUploadIntent, createRepo());
  }

  function wireReadinessTransactions(routes: any, stops: any, exceptions: any) {
    routes.transactionRepositories.set(RouteRunStop, stops);
    routes.transactionRepositories.set(DispatchException, exceptions);
  }

  const audit = { record: jest.fn() } as any;

  it('returns validated proof summaries only for the proof queue, not signature data or other tenants', async () => {
    const actor = { organizationId: 'org-1', roles: ['DISPATCHER'] };
    const routes = createRepo([{ id: 'r', organizationId: 'org-1', status: 'completed', jobIds: [] }]);
    const stops = createRepo(['signed', 'partial', 'unsigned', 'optional'].map(id => ({
      id, organizationId: 'org-1', routeId: 'r', proofRequired: id !== 'optional',
    })));
    const metadata = { signerName: 'Synthetic signer', strokes: [[{ x: 0.1, y: 0.2 }, { x: 0.2, y: 0.3 }]] };
    const proof = { id: 'secret-id', type: 'SIGNATURE', organizationId: 'org-1', metadata, uri: 'private-location' };
    const proofs = createRepo([
      { ...proof, routeRunStopId: 'signed' },
      { ...proof, routeRunStopId: 'partial', metadata: { signerName: 'Invalid' } },
      { ...proof, routeRunStopId: 'partial', type: 'DOCUMENT' },
      { ...proof, routeRunStopId: 'unsigned', organizationId: 'org-2' },
    ]);
    const service = new RouteRunsService(routes as any, stops as any, createRepo() as any,
      createRepo() as any, createRepo() as any, proofs as any, audit);
    const ordinary = await service.board(actor);
    expect(ordinary.routeRunStops[0]).not.toHaveProperty('proofStatus');
    expect(proofs.find).not.toHaveBeenCalled();
    const queue = await service.board(actor, true);
    expect(proofs.find).toHaveBeenCalledTimes(1);
    expect(queue.routeRunStops).toMatchObject([
      { id: 'signed', proofStatus: { requiredProofComplete: true, signatureCaptured: true } },
      { id: 'partial', proofStatus: { requiredProofComplete: false, capturedCount: 1 } },
      { id: 'unsigned', proofStatus: { requiredProofComplete: false, capturedCount: 0 } },
      { id: 'optional', proofStatus: { proofRequired: false } },
    ]);
    expect(JSON.stringify(queue.routeRunStops)).not.toMatch(/private-location|secret-id|signerName|strokes|ProofIds?/);
  });

  // These tests isolate presentation/notifications. The real lifetime boundary,
  // signed-token path and migration triggers are exercised in the PostgreSQL suite.
  function wireLifetimeFixture(service: RouteRunsService, routes: any) {
    Object.assign(service, { publicTrackingLifetime: {
      issue: jest.fn(async (routeId: string, organizationId: string) => ({
        link: { id: 'synthetic-link' },
        recipientJobIds: (await routes.findOne({ where: { id: routeId, organizationId } }))?.jobIds || [],
        serviceAccessVersion: 0,
      })),
      read: jest.fn(async (claims: any, present: any) => present(await routes.findOne({
        where: { id: claims.routeId, organizationId: claims.organizationId },
      }), true)),
    } });
  }

  it('notifies only jobs on the freshly locked route, not a detached pre-move route', async () => {
    const staleRoute = { id: 'route-1', organizationId: 'org-1', jobIds: ['job-moved'] };
    const routes = createRepo([{ ...staleRoute, jobIds: ['job-current'] }]);
    const notifyCustomer = jest.fn(async () => ({ ok: true }));
    const signAsync = jest.fn(async () => 'synthetic-tracking-token');
    const issue = jest.fn(async () => ({
      link: { id: 'new-link' }, recipientJobIds: ['job-current'], serviceAccessVersion: 0,
    }));
    const service = new RouteRunsService(routes, createRepo(), createRepo(), createRepo(),
      createRepo(), createRepo(), audit);
    Object.assign(service, {
      notificationsService: { notifyCustomer }, jwtService: { signAsync },
      publicTrackingLifetime: { issue },
    });

    await (service as any).notifyRouteJobs(staleRoute, 'assignment', { expectedServiceAccessVersion: 0 },
      { organizationId: 'org-1' });
    expect(notifyCustomer).toHaveBeenCalledTimes(1);
    expect(notifyCustomer).toHaveBeenCalledWith(expect.objectContaining({
      routeId: 'route-1', jobId: 'job-current', expectedServiceAccessVersion: 0,
    }));
    expect(signAsync).toHaveBeenCalledWith(expect.objectContaining({ linkId: 'new-link' }),
      expect.anything());

    await (service as any).notifyRouteJobs(staleRoute, 'en_route', { jobId: 'job-moved', expectedServiceAccessVersion: 0 },
      { organizationId: 'org-1' });
    expect(notifyCustomer).toHaveBeenCalledTimes(1);
  });

  it('binds dispatch, stop, and exception notices to the service epoch of their committed action', async () => {
    const routes = createRepo([{ id: 'route-1', organizationId: 'org-1', status: 'planned',
      workflowStatus: 'planned', jobIds: ['job-1'] }]);
    const stops = createRepo([{ id: 'stop-1', organizationId: 'org-1', routeId: 'route-1',
      jobId: 'job-1', status: 'DISPATCHED', stopSequence: 1 }]);
    const exceptions = createRepo();
    wireStopTransactions(routes, stops, createRepo(), exceptions);
    routes.transactionRepositories.set(OrganizationServiceAccess, createRepo([{
      organizationId: 'org-1', status: 'active', version: 4,
    }]));
    const notifyRouteJobs = jest.fn(async () => undefined);
    const service = new RouteRunsService(routes, stops, createRepo(), createRepo(), exceptions,
      createRepo(), audit);
    Object.assign(service, {
      getDispatchReadiness: jest.fn(async () => ({ ready: true, blockers: [] })),
      notifyRouteJobs,
    });
    const actor = { organizationId: 'org-1', userId: 'dispatcher-1' };

    await service.dispatchRoute('route-1', {}, actor);
    expect(notifyRouteJobs).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'route-1' }),
      'assignment', { expectedServiceAccessVersion: 4 }, actor);

    await routes.save({ ...(await routes.findOne({ where: { id: 'route-1' } })), status: 'in_progress' });
    await service.markArrived('stop-1', actor);
    expect(notifyRouteJobs).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'route-1' }),
      'arriving_soon', expect.objectContaining({ jobId: 'job-1', expectedServiceAccessVersion: 4 }), actor);

    await service.createException({ routeId: 'route-1', code: 'CUSTOMER_REPORTED',
      message: 'Synthetic exception' }, actor);
    expect(notifyRouteJobs).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'route-1' }),
      'exception', expect.objectContaining({ expectedServiceAccessVersion: 4 }), actor);
  });

  it('creates an exception when a stop fails and resolves it', async () => {
    const routes = createRepo([{ id: 'route-1', organizationId: 'org-1', status: 'in_progress', workflowStatus: 'in_progress' }]);
    const routeRunStops = createRepo([{ id: 'stop-1', organizationId: 'org-1', routeId: 'route-1', status: 'DISPATCHED', stopSequence: 1 }]);
    const assignments = createRepo();
    const events = createRepo();
    const exceptions = createRepo();
    const proofs = createRepo();

    wireStopTransactions(routes, routeRunStops, events, exceptions, proofs);
    const service = new RouteRunsService(routes, routeRunStops, assignments, events, exceptions, proofs, audit);
    const webhook = jest.fn(async () => ({ queued: 1 }));
    Object.assign(service, { platformService: { dispatchWebhookEvent: webhook } });
    const failed = await service.failStop('stop-1', 'Customer unavailable', { userId: 'user-1', organizationId: 'org-1' });

    expect(failed.stop.status).toBe('FAILED');
    expect(failed.exception.code).toBe('STOP_FAILED');

    const acknowledged = await service.resolveException(failed.exception.id,
      { userId: 'user-1', organizationId: 'org-1' }, 'ACKNOWLEDGED');
    expect(acknowledged.exception.status).toBe('ACKNOWLEDGED');
    expect(webhook).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'exception.acknowledged' }),
      expect.anything());

    const resolved = await service.resolveException(failed.exception.id, { userId: 'user-1', organizationId: 'org-1' }, 'RESOLVED');
    expect(resolved.exception.status).toBe('RESOLVED');
    expect(webhook).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'exception.resolved' }),
      expect.anything());
  });

  it.each(['completed', 'cancelled'] as const)(
    'rejects stop lifecycle transitions after the route is %s without side effects',
    async (status) => {
      const routes = createRepo([{ id: 'route-1', organizationId: 'org-1', status, jobIds: ['job-1'] }]);
      const stops = createRepo([{ id: 'stop-1', organizationId: 'org-1', routeId: 'route-1',
        jobId: 'job-1', status: 'ARRIVED', proofRequired: false, stopSequence: 1 }]);
      const assignments = createRepo();
      const events = createRepo();
      const exceptions = createRepo();
      const proofs = createRepo();
      const guardAudit = { record: jest.fn() } as any;
      const webhook = jest.fn();
      const notifyCustomer = jest.fn();
      wireStopTransactions(routes, stops, events, exceptions, proofs);
      const service = new RouteRunsService(routes, stops, assignments, events, exceptions, proofs, guardAudit);
      Object.assign(service, {
        platformService: { dispatchWebhookEvent: webhook },
        notificationsService: {
          notifyCustomer,
          getCustomerNotificationPolicy: jest.fn(async () => ({ completionVarianceThresholdMeters: 250 })),
        },
        jwtService: { signAsync: jest.fn(async () => 'synthetic-tracking-token') },
        publicTrackingLifetime: { issue: jest.fn(async () => ({
          link: { id: 'synthetic-link' }, recipientJobIds: ['job-1'],
        })) },
      });
      const actor = { userId: 'user-1', organizationId: 'org-1' };

      await expect(service.markArrived('stop-1', actor)).rejects.toThrow('Route is no longer active');
      await expect(service.markServiced('stop-1', actor)).rejects.toThrow('Route is no longer active');
      await expect(service.failStop('stop-1', 'Unable to deliver', actor)).rejects.toThrow('Route is no longer active');
      await expect(service.rescheduleStop('stop-1', 'Customer requested another day', actor))
        .rejects.toThrow('Route is no longer active');
      expect((await stops.findOne({ where: { id: 'stop-1', organizationId: 'org-1' } })).status).toBe('ARRIVED');
      expect(stops.save).not.toHaveBeenCalled();
      expect(events.save).not.toHaveBeenCalled();
      expect(exceptions.save).not.toHaveBeenCalled();
      expect(guardAudit.record).not.toHaveBeenCalled();
      expect(notifyCustomer).not.toHaveBeenCalled();
      expect(webhook).not.toHaveBeenCalled();
    },
  );

  it.each(['planned', 'assigned'] as const)(
    'does not record a driver outcome before a %s route starts', async (status) => {
      const routes = createRepo([{ id: 'route-1', organizationId: 'org-1', status }]);
      const stops = createRepo([{ id: 'stop-1', organizationId: 'org-1', routeId: 'route-1',
        status: 'DISPATCHED', stopSequence: 1 }]);
      const events = createRepo();
      const exceptions = createRepo();
      const guardAudit = { record: jest.fn() } as any;
      wireStopTransactions(routes, stops, events, exceptions);
      const service = new RouteRunsService(routes, stops, createRepo(), events, exceptions,
        createRepo(), guardAudit);
      const actor = { userId: 'user-1', organizationId: 'org-1' };

      await expect(service.markArrived('stop-1', actor)).rejects.toThrow('Route has not started');
      await expect(service.failStop('stop-1', 'Unable to deliver', actor)).rejects.toThrow('Route has not started');
      await expect(service.rescheduleStop('stop-1', 'Customer requested another day', actor))
        .rejects.toThrow('Route has not started');
      expect((await stops.findOne({ where: { id: 'stop-1' } })).status).toBe('DISPATCHED');
      expect(stops.save).not.toHaveBeenCalled();
      expect(events.save).not.toHaveBeenCalled();
      expect(exceptions.save).not.toHaveBeenCalled();
      expect(guardAudit.record).not.toHaveBeenCalled();
    },
  );

  it.each(['SERVICED', 'FAILED', 'RESCHEDULED', 'SKIPPED'] as const)(
    'does not replace a %s terminal stop outcome', async (status) => {
      const routes = createRepo([{ id: 'route-1', organizationId: 'org-1', status: 'in_progress' }]);
      const stops = createRepo([{ id: 'stop-1', organizationId: 'org-1', routeId: 'route-1',
        status, stopSequence: 1 }]);
      const events = createRepo();
      const exceptions = createRepo();
      const guardAudit = { record: jest.fn() } as any;
      wireStopTransactions(routes, stops, events, exceptions);
      const service = new RouteRunsService(routes, stops, createRepo(), events, exceptions,
        createRepo(), guardAudit);
      const actor = { userId: 'user-1', organizationId: 'org-1' };

      await expect(service.markArrived('stop-1', actor)).rejects.toThrow('terminal outcome');
      await expect(service.failStop('stop-1', 'Unable to deliver', actor)).rejects.toThrow('terminal outcome');
      expect((await stops.findOne({ where: { id: 'stop-1' } })).status).toBe(status);
      expect(stops.save).not.toHaveBeenCalled();
      expect(events.save).not.toHaveBeenCalled();
      expect(exceptions.save).not.toHaveBeenCalled();
      expect(guardAudit.record).not.toHaveBeenCalled();
    },
  );

  it.each(['completed', 'cancelled'] as const)(
    'rejects proof and note mutations after a route is %s', async (status) => {
      const routes = createRepo([{ id: 'route-1', organizationId: 'org-1', status }]);
      const stops = createRepo([{ id: 'stop-1', organizationId: 'org-1', routeId: 'route-1',
        status: 'SERVICED', stopSequence: 1 }]);
      const events = createRepo();
      const proofs = createRepo();
      const guardAudit = { record: jest.fn() } as any;
      wireStopTransactions(routes, stops, events, createRepo(), proofs);
      const storage = { planProofFile: jest.fn(() => ({ uri: 'r2://proof', metadata: {
        storageKey: 'proof', storageProvider: 'r2', storageBucket: 'test',
      } })), saveProofFile: jest.fn() };
      const service = new RouteRunsService(routes, stops, createRepo(), events,
        createRepo(), proofs, guardAudit);
      Object.assign(service, { proofStorage: storage });
      const actor = { userId: 'user-1', organizationId: 'org-1' };
      const file = { buffer: Buffer.from('%PDF-1.7\nsynthetic proof'),
        originalname: 'receipt.pdf', mimetype: 'application/pdf' };

      await expect(service.addProof('stop-1', { type: 'SIGNATURE', uri: 'inline-signature',
        metadata: { signerName: 'Signer', strokes: [[{ x: 0.1, y: 0.2 }, { x: 0.2, y: 0.3 }]] },
      }, actor)).rejects.toThrow('Route is no longer active');
      await expect(service.addProofFile('stop-1', { type: 'DOCUMENT' }, file, actor))
        .rejects.toThrow('Route is no longer active');
      await expect(service.recordProofDecision('stop-1', { type: 'BOL', required: false }, actor))
        .rejects.toThrow('Route is no longer active');
      await expect(service.addNote('stop-1', 'Late edit', actor))
        .rejects.toThrow('Route is no longer active');
      expect(proofs.save).not.toHaveBeenCalled();
      expect(events.save).not.toHaveBeenCalled();
      expect(stops.save).not.toHaveBeenCalled();
      expect(routes.transactionRepositories.get(ProofUploadIntent).save).not.toHaveBeenCalled();
      expect(storage.saveProofFile).not.toHaveBeenCalled();
      expect(guardAudit.record).not.toHaveBeenCalled();
    },
  );

  it('adds notes without resetting stop status and exposes timeline/proofs', async () => {
    const routes = createRepo([{ id: 'route-1', organizationId: 'org-1', status: 'in_progress', workflowStatus: 'in_progress' }]);
    const routeRunStops = createRepo([{ id: 'stop-1', organizationId: 'org-1', routeId: 'route-1', status: 'ARRIVED', stopSequence: 1 }]);
    const assignments = createRepo();
    const events = createRepo();
    const exceptions = createRepo();
    const proofs = createRepo();

    wireStopTransactions(routes, routeRunStops, events, exceptions, proofs);
    const service = new RouteRunsService(routes, routeRunStops, assignments, events, exceptions, proofs, audit);
    const noted = await service.addNote('stop-1', 'Gate code required', { userId: 'user-1', organizationId: 'org-1' });
    await expect(service.addProof('stop-1', { type: 'PHOTO', uri: 'https://example.test/proof.jpg' }, { userId: 'user-1', organizationId: 'org-1' })).rejects.toThrow('upload endpoint');
    expect(proofs.save).not.toHaveBeenCalled();
    const proof = await service.addProof('stop-1', { type: 'SIGNATURE', uri: 'inline-signature', metadata: {
      signerName: 'Test signer', strokes: [[{ x: 0.1, y: 0.2 }, { x: 0.2, y: 0.3 }]],
    } }, { userId: 'user-1', organizationId: 'org-1' });
    const timeline = await service.getStopTimeline('stop-1', { userId: 'user-1', organizationId: 'org-1' });
    const proofList = await service.getStopProofs('stop-1', { userId: 'user-1', organizationId: 'org-1' });

    expect(noted.stop.status).toBe('ARRIVED');
    expect(noted.stop.notes).toBe('Gate code required');
    expect(timeline.events.map((event: any) => event.eventType)).toContain('NOTE_ADDED');
    expect(proof.proof.type).toBe('SIGNATURE');
    expect(proofList.proofs).toHaveLength(1);
  });

  it('records no successful proof side effects on storage failure and allows one successful retry', async () => {
    const routes = createRepo([{ id: 'route-1', organizationId: 'org-1', status: 'in_progress' }]);
    const stops = createRepo([{ id: 'stop-1', organizationId: 'org-1', routeId: 'route-1', status: 'ARRIVED' }]);
    const events = createRepo();
    const proofs = createRepo();
    const proofAudit = { record: jest.fn() };
    const platformService = { dispatchWebhookEvent: jest.fn(async () => undefined) };
    const proofStorage = { saveProofFile: jest.fn(), planProofFile: jest.fn() };
    const service = new RouteRunsService(routes, stops, createRepo(), events, createRepo(), proofs, proofAudit as any);
    wireStopTransactions(routes, stops, events, createRepo(), proofs);
    Object.assign(service, { proofStorage, platformService });
    const actor = { userId: 'user-1', organizationId: 'org-1' };
    const file = { buffer: Buffer.from('%PDF-1.7\nsynthetic proof'), originalname: 'receipt.pdf', mimetype: 'application/pdf' };
    const stored = {
      uri: 'r2://synthetic/owned-proof',
      metadata: { storageProvider: 'r2', storageKey: 'owned-proof', originalName: 'receipt.pdf', mimeType: 'application/pdf', size: file.buffer.length },
    };
    proofStorage.planProofFile.mockReturnValue(stored);
    proofStorage.saveProofFile.mockRejectedValueOnce(new ServiceUnavailableException('Storage temporarily unavailable'));
    await expect(service.addProofFile('stop-1', { type: 'DOCUMENT' }, file, actor)).rejects.toThrow('temporarily unavailable');
    expect(proofs.save).not.toHaveBeenCalled();
    expect(events.save).not.toHaveBeenCalled();
    expect(stops.save).not.toHaveBeenCalled();
    expect(proofAudit.record).not.toHaveBeenCalled();
    expect(platformService.dispatchWebhookEvent).not.toHaveBeenCalled();
    expect((await service.getStopProofs('stop-1', actor)).proofs).toEqual([]);

    proofStorage.saveProofFile.mockResolvedValueOnce(stored);
    const result = await service.addProofFile('stop-1', { type: 'DOCUMENT' }, file, actor);
    expect(result.ok).toBe(true);
    expect(result.proof).toMatchObject({ organizationId: 'org-1', routeRunStopId: 'stop-1', uri: stored.uri });
    expect(proofStorage.saveProofFile).toHaveBeenLastCalledWith(expect.objectContaining({ organizationId: 'org-1', routeRunStopId: 'stop-1', buffer: file.buffer }), stored);
    expect(proofs.save).toHaveBeenCalledTimes(1);
    expect(events.save).toHaveBeenCalledTimes(1);
    expect(proofAudit.record).toHaveBeenCalledTimes(1);
    expect(platformService.dispatchWebhookEvent).toHaveBeenCalledTimes(1);
    expect(stops.save).not.toHaveBeenCalled();
    expect((await service.getStopProofs('stop-1', actor)).proofs).toHaveLength(1);
  });

  it.each(['dispatch', 'start'] as const)('rejects %s of unconfirmed or changed cargo before any webhook', async (action) => {
    const org = 'org-1';
    const job = confirmedTestJob('job-1', org);
    const route = { id: 'route-cargo', organizationId: org, driverId: 'driver-1', vehicleId: 'vehicle-1',
      jobIds: [job.id], status: 'planned', routeData: { ...verifiedRouteData, cargoInputs: testCargoInputs([job.id], org) } };
    const routes = createRepo([route]);
    const stops = createRepo([{ id: 'stop-1', routeId: route.id, organizationId: org, jobId: job.id }]);
    const exceptions = createRepo();
    wireReadinessTransactions(routes, stops, exceptions);
    const hook = jest.fn();
    const service = new RouteRunsService(routes, stops, createRepo(), createRepo(), exceptions, createRepo(), audit);
    Object.assign(service, { platformService: { dispatchWebhookEvent: hook } });
    const attempt = () => action === 'dispatch' ? service.dispatchRoute(route.id, {}, { organizationId: org }) :
      service.startRoute(route.id, { organizationId: org });
    routes.transactionRepositories.set(Job, createRepo([{ ...job, cargoConfirmation: null }]));
    await expect(attempt()).rejects.toMatchObject({ response: { blockers: expect.arrayContaining([
      expect.objectContaining({ code: 'CARGO_CONFIRMATION_REQUIRED', jobId: job.id }),
    ]) } });
    const changed = confirmedTestJob(job.id, org, { quantity: 2 });
    routes.transactionRepositories.set(Job, createRepo([changed]));
    await expect(attempt()).rejects.toMatchObject({ response: { blockers: expect.arrayContaining([
      expect.objectContaining({ code: 'CARGO_REOPTIMIZATION_REQUIRED', jobId: job.id }),
    ]) } });
    expect(routes.save).not.toHaveBeenCalled();
    expect(hook).not.toHaveBeenCalled();
  });

  it('records audit entries for route and stop lifecycle transitions', async () => {
    audit.record.mockClear();
    const routes = createRepo([{ id: 'route-1', organizationId: 'org-1', status: 'assigned', workflowStatus: 'ready_for_dispatch',
      driverId: 'driver-1', vehicleId: 'vehicle-1', jobIds: ['job-1'], totalDurationMinutes:60,
      routeData: { ...verifiedRouteData, cargoInputs: testCargoInputs(['job-1'], 'org-1') } }]);
    const job = confirmedTestJob('job-1', 'org-1', { assignedRouteId: 'route-1' });
    routes.transactionRepositories.set(Job, Object.assign(createRepo([job]), {
      createQueryBuilder: () => ({ where: jest.fn().mockReturnThis(), andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(), setLock: jest.fn().mockReturnThis(), getMany: async () => [job],
        update: jest.fn().mockReturnThis(), set: jest.fn().mockReturnThis(), execute: async () => ({ affected: 1 }) }),
    }));
    const routeRunStops = createRepo([{ id: 'stop-1', organizationId: 'org-1', routeId: 'route-1', jobId: 'job-1', status: 'DISPATCHED', stopSequence: 1 }]);
    const assignments = createRepo();
    const events = createRepo();
    const exceptions = createRepo();
    const proofs = createRepo();

    wireStopTransactions(routes, routeRunStops, events, exceptions, proofs);
    routes.transactionRepositories.set(Vehicle, createRepo([{ id: 'vehicle-1', organizationId: 'org-1' }]));
    const service = new RouteRunsService(routes, routeRunStops, assignments, events, exceptions, proofs, audit);
    await service.startRoute('route-1', { userId: 'user-1', organizationId: 'org-1' });
    await service.markArrived('stop-1', { userId: 'user-1', organizationId: 'org-1' });
    await service.markServiced('stop-1', { userId: 'user-1', organizationId: 'org-1' });
    await service.completeRoute('route-1', { userId: 'user-1', organizationId: 'org-1' });

    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      entityType: 'route_run',
      entityId: 'route-1',
      action: 'route-run.started',
    }));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      entityType: 'route_run_stop',
      entityId: 'stop-1',
      action: 'route-run-stop.serviced',
    }));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      entityType: 'route_run',
      entityId: 'route-1',
      action: 'route-run.completed',
    }));
  });

  it.each(['completed', 'cancelled'] as const)(
    'does not restart or reassign a %s route run',
    async (status) => {
      const actualStart = new Date('2026-09-01T09:00:00.000Z');
      const routes = createRepo([{
        id: 'route-1', organizationId: 'org-1', status,
        workflowStatus: status, actualStart, vehicleId: 'vehicle-1',
        driverId: null, routeData: verifiedRouteData,
      }]);
      const assignments = createRepo();
      routes.transactionRepositories.set(RouteAssignment, assignments);
      const guardAudit = { record: jest.fn() } as any;
      const webhook = jest.fn();
      const service = new RouteRunsService(
        routes, createRepo(), assignments, createRepo(), createRepo(), createRepo(),
        guardAudit, createRepo(), createRepo([{ id: 'vehicle-1', organizationId: 'org-1' }]),
      );
      Object.assign(service, { platformService: { dispatchWebhookEvent: webhook } });
      const actor = { userId: 'dispatcher-1', organizationId: 'org-1' };

      await expect(service.startRoute('route-1', actor)).rejects.toThrow('Route is no longer active');
      await expect(service.reassign('route-1', { reason: 'late change' }, actor))
        .rejects.toThrow('Route is no longer active');

      expect(await routes.findOne({ where: { id: 'route-1', organizationId: 'org-1' } }))
        .toMatchObject({ status, workflowStatus: status, actualStart });
      expect(routes.save).not.toHaveBeenCalled();
      expect(assignments.save).not.toHaveBeenCalled();
      expect(guardAudit.record).not.toHaveBeenCalled();
      expect(webhook).not.toHaveBeenCalled();
    },
  );

  it('does not complete a route with unresolved stops or emit completion side effects', async () => {
    audit.record.mockClear();
    const routes = createRepo([{ id: 'route-1', organizationId: 'org-1', status: 'in_progress',
      workflowStatus: 'in_progress', jobIds: ['job-1'] }]);
    const stops = createRepo([{ id: 'stop-1', organizationId: 'org-1', routeId: 'route-1',
      jobId: 'job-1', status: 'ARRIVED', stopSequence: 1 }]);
    const events = createRepo();
    const proofs = createRepo();
    wireStopTransactions(routes, stops, events, createRepo(), proofs);
    routes.transactionRepositories.set(Job, {
      createQueryBuilder: () => ({
        where: () => ({
          andWhere: () => ({
            orderBy: () => ({
              setLock: () => ({ getMany: async () => [{ id: 'job-1', assignedRouteId: 'route-1' }] }),
            }),
          }),
        }),
      }),
    });
    const service = new RouteRunsService(routes, stops, createRepo(), events, createRepo(), proofs, audit);

    await expect(service.completeRoute('route-1', { userId: 'user-1', organizationId: 'org-1' }))
      .rejects.toThrow('Route cannot be completed');
    expect((await routes.findOne({ where: { id: 'route-1' } })).status).toBe('in_progress');
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('sends one timed on-the-way notification only for the next eligible stop', async () => {
    const now = new Date('2026-08-04T14:00:00.000Z');
    const routes = createRepo([{
      id: 'route-1',
      organizationId: 'org-1',
      driverId: 'driver-1',
      vehicleId: 'vehicle-1',
      status: 'in_progress',
      workflowStatus: 'in_progress',
      jobIds: ['job-1', 'job-2'],
    }]);
    const routeRunStops = createRepo([
      { id: 'stop-1', organizationId: 'org-1', routeId: 'route-1', jobId: 'job-1', jobStopId: 'job-stop-1', status: 'PENDING', stopSequence: 1, plannedArrival: new Date(now.getTime() + 10 * 60_000) },
      { id: 'stop-2', organizationId: 'org-1', routeId: 'route-1', jobId: 'job-2', jobStopId: 'job-stop-2', status: 'PENDING', stopSequence: 2, plannedArrival: new Date(now.getTime() + 20 * 60_000) },
    ]);
    const notifications = {
      getCustomerNotificationPolicy: jest.fn(async () => ({
        onTheWayEnabled: true,
        onTheWayMinutesBefore: 30,
        onTheWayRequirePreviousCompletion: true,
        completionVarianceThresholdMeters: 250,
      })),
      notifyCustomer: jest.fn(async () => []),
    } as any;
    const jwtService = { signAsync: jest.fn(async () => 'tracking-token') } as any;
    const service = new RouteRunsService(
      routes,
      routeRunStops,
      createRepo(),
      createRepo(),
      createRepo(),
      createRepo(),
      audit,
      undefined,
      undefined,
      undefined,
      undefined,
      jwtService,
      notifications,
    );

    wireLifetimeFixture(service, routes);
    const result = await service.processTimedCustomerNotifications(now);

    expect(result).toEqual({ processedRoutes: 1, eligibleStops: 1 });
    expect(notifications.notifyCustomer).toHaveBeenCalledTimes(1);
    expect(notifications.notifyCustomer).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: 'org-1',
      routeId: 'route-1',
      routeRunStopId: 'stop-1',
      jobId: 'job-1',
      eventType: 'en_route',
      eta: new Date(now.getTime() + 10 * 60_000).toISOString(),
    }));
  });

  it('does not replay old-route notices or issue a new old-route link after reactivation', async () => {
    const now = new Date('2026-08-04T14:00:00.000Z');
    const routes = createRepo([{ id: 'route-old', organizationId: 'org-1',
      status: 'in_progress', jobIds: ['job-old'], createdAt: new Date(now.getTime() - 86_400_000) }]);
    const stops = createRepo([{ id: 'stop-old', organizationId: 'org-1', routeId: 'route-old',
      jobId: 'job-old', status: 'PENDING', stopSequence: 1, plannedArrival: now }]);
    const access = createRepo([{ organizationId: 'org-1', status: 'suspended', version: 1,
      changedAt: new Date(now.getTime() - 3_600_000) }]);
    routes.transactionRepositories.set(OrganizationServiceAccess, access);
    const notifications = { getCustomerNotificationPolicy: jest.fn(async () => ({
      onTheWayEnabled: true, onTheWayMinutesBefore: 30,
      onTheWayRequirePreviousCompletion: true,
    })), notifyCustomer: jest.fn(async () => []) };
    const issue = jest.fn(async (routeId: string) => ({ link: { id: `link-${routeId}` },
      recipientJobIds: routeId === 'route-old' ? ['job-old'] : ['job-new'], serviceAccessVersion: 2 }));
    const service = new RouteRunsService(routes, stops, createRepo(), createRepo(),
      createRepo(), createRepo(), audit);
    Object.assign(service, { notificationsService: notifications,
      publicTrackingLifetime: { issue }, jwtService: { signAsync: jest.fn(async () => 'token') } });

    expect(await service.processTimedCustomerNotifications(now))
      .toEqual({ processedRoutes: 1, eligibleStops: 0 });
    await access.save({ organizationId: 'org-1', status: 'active', version: 2,
      changedAt: new Date(now.getTime() - 60_000) });
    expect(await service.processTimedCustomerNotifications(now))
      .toEqual({ processedRoutes: 1, eligibleStops: 0 });
    expect(issue).not.toHaveBeenCalled();
    expect(notifications.notifyCustomer).not.toHaveBeenCalled();

    await routes.save({ id: 'route-new', organizationId: 'org-1', status: 'in_progress',
      jobIds: ['job-new'], createdAt: new Date(now.getTime() - 30_000) });
    await stops.save({ id: 'stop-new', organizationId: 'org-1', routeId: 'route-new',
      jobId: 'job-new', status: 'PENDING', stopSequence: 1, plannedArrival: now });
    expect(await service.processTimedCustomerNotifications(now))
      .toEqual({ processedRoutes: 2, eligibleStops: 1 });
    expect(issue).toHaveBeenCalledTimes(1);
    expect(issue).toHaveBeenCalledWith('route-new', 'org-1', expect.any(Date), expect.any(Function),
      { automaticTimedNotice: true });
    expect(notifications.notifyCustomer).toHaveBeenCalledWith(expect.objectContaining({
      routeId: 'route-new', jobId: 'job-new', eventType: 'en_route', expectedServiceAccessVersion: 2,
    }));
  });

  it('continues time-sensitive notices for another tenant after one route fails', async () => {
    const now = new Date('2026-08-04T14:00:00.000Z');
    const routes = createRepo([
      { id: 'route-bad', organizationId: 'org-1', status: 'in_progress',
        jobIds: ['job-bad'], plannedStart: new Date(now.getTime() - 60_000) },
      { id: 'route-good', organizationId: 'org-2', status: 'in_progress',
        jobIds: ['job-good'], plannedStart: now },
    ]);
    const stops = createRepo([
      { id: 'stop-bad', organizationId: 'org-1', routeId: 'route-bad',
        jobId: 'job-bad', status: 'PENDING', stopSequence: 1, plannedArrival: now },
      { id: 'stop-good', organizationId: 'org-2', routeId: 'route-good',
        jobId: 'job-good', status: 'PENDING', stopSequence: 1, plannedArrival: now },
    ]);
    const notifications = { getCustomerNotificationPolicy: jest.fn(async () => ({
      onTheWayEnabled: true, onTheWayMinutesBefore: 30,
      onTheWayRequirePreviousCompletion: true,
    })), notifyCustomer: jest.fn(async () => []) };
    const issue = jest.fn(async (routeId: string) => {
      if (routeId === 'route-bad') throw new ServiceUnavailableException('Synthetic provider failure');
      return { link: { id: 'good-link' }, recipientJobIds: ['job-good'] };
    });
    const service = new RouteRunsService(routes, stops, createRepo(), createRepo(),
      createRepo(), createRepo(), audit);
    Object.assign(service, { notificationsService: notifications,
      publicTrackingLifetime: { issue }, jwtService: { signAsync: jest.fn(async () => 'token') } });

    expect(await service.processTimedCustomerNotifications(now))
      .toEqual({ processedRoutes: 2, eligibleStops: 1 });
    expect(issue).toHaveBeenCalledTimes(2);
    expect(notifications.notifyCustomer).toHaveBeenCalledTimes(1);
    expect(notifications.notifyCustomer).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: 'org-2', routeId: 'route-good', jobId: 'job-good', eventType: 'en_route',
    }));
  });

  it('treats reactivation during timed link issuance as an unsent notice, not a route-start failure', async () => {
    const now = new Date('2026-08-04T14:00:00.000Z');
    const routes = createRepo([{ id: 'route-1', organizationId: 'org-1', status: 'in_progress',
      jobIds: ['job-1'] }]);
    const stops = createRepo([{ id: 'stop-1', organizationId: 'org-1', routeId: 'route-1',
      jobId: 'job-1', status: 'PENDING', stopSequence: 1, plannedArrival: now }]);
    const notifyCustomer = jest.fn();
    const service = new RouteRunsService(routes, stops, createRepo(), createRepo(),
      createRepo(), createRepo(), audit);
    Object.assign(service, { notificationsService: { getCustomerNotificationPolicy: jest.fn(async () => ({
      onTheWayEnabled: true, onTheWayMinutesBefore: 30,
      onTheWayRequirePreviousCompletion: true,
    })), notifyCustomer }, publicTrackingLifetime: { issue: jest.fn(async () => {
      throw new TimedNoticeIneligibleError();
    }) }, jwtService: { signAsync: jest.fn() } });

    await expect((service as any).processRouteTimedNotifications(
      await routes.findOne({ where: { id: 'route-1' } }), now,
    )).resolves.toBe(0);
    expect(notifyCustomer).not.toHaveBeenCalled();
  });

  it('records completion-location variance and opens an exception outside the configured radius', async () => {
    const telemetryAt = new Date();
    const routes = createRepo([{
      id: 'route-1',
      organizationId: 'org-1',
      driverId: 'driver-1',
      vehicleId: 'vehicle-1',
      status: 'in_progress',
      workflowStatus: 'in_progress',
      jobIds: ['job-1'],
    }]);
    const routeRunStops = createRepo([{
      id: 'stop-1',
      organizationId: 'org-1',
      routeId: 'route-1',
      jobId: 'job-1',
      jobStopId: 'job-stop-1',
      status: 'ARRIVED',
      stopSequence: 1,
      proofRequired: false,
    }]);
    const events = createRepo();
    const exceptions = createRepo();
    const telemetry = createRepo([{
      id: 'telemetry-1',
      vehicleId: 'vehicle-1',
      vehicle: { organizationId: 'org-1' },
      location: { lat: 41.891, lng: -87.631 },
      timestamp: telemetryAt,
    }]);
    const jobStops = createRepo([{
      id: 'job-stop-1',
      organizationId: 'org-1',
      jobId: 'job-1',
      location: { lat: 41.881, lng: -87.631 },
    }]);
    const drivers = createRepo([{
      id: 'driver-1',
      organizationId: 'org-1',
      email: 'driver@trovan.test',
    }]);
    const notifications = {
      getCustomerNotificationPolicy: jest.fn(async () => ({
        onTheWayEnabled: true,
        onTheWayMinutesBefore: 30,
        onTheWayRequirePreviousCompletion: true,
        completionVarianceThresholdMeters: 250,
      })),
      notifyCustomer: jest.fn(async () => []),
      list: jest.fn(async () => []),
    } as any;
    const jwtService = { signAsync: jest.fn(async () => 'tracking-token') } as any;
    wireStopTransactions(routes, routeRunStops, events, exceptions, createRepo());
    routes.transactionRepositories.set(Driver, drivers);
    const service = new RouteRunsService(
      routes,
      routeRunStops,
      createRepo(),
      events,
      exceptions,
      createRepo(),
      audit,
      drivers,
      undefined,
      telemetry,
      undefined,
      jwtService,
      notifications,
      undefined,
      undefined,
      undefined,
      jobStops,
    );

    wireLifetimeFixture(service, routes);
    const result = await service.markServiced('stop-1', {
      userId: 'driver-1',
      email: 'driver@trovan.test',
      organizationId: 'org-1',
      roles: ['DRIVER'],
    });
    const timeline = await service.getStopTimeline('stop-1', {
      userId: 'driver-1',
      email: 'driver@trovan.test',
      organizationId: 'org-1',
      roles: ['DRIVER'],
    });
    const listedExceptions = await exceptions.find();

    expect(result.stop.status).toBe('SERVICED');
    expect(timeline.events[0].payload.completionLocationEvidence).toMatchObject({
      status: 'attention',
      thresholdMeters: 250,
    });
    expect(timeline.events[0].payload.completionLocationEvidence.varianceMeters).toBeGreaterThan(1000);
    expect(listedExceptions).toContainEqual(expect.objectContaining({
      code: 'COMPLETION_LOCATION_VARIANCE',
      status: 'OPEN',
    }));
  });

  it('creates manual exceptions for either a route or a stop and keeps them open in the queue', async () => {
    audit.record.mockClear();
    const routes = createRepo([{ id: 'route-1', organizationId: 'org-1', status: 'assigned', workflowStatus: 'ready_for_dispatch' }]);
    const routeRunStops = createRepo([{ id: 'stop-1', organizationId: 'org-1', routeId: 'route-1', jobId: 'job-1', status: 'DISPATCHED', stopSequence: 1 }]);
    const assignments = createRepo();
    const events = createRepo();
    const exceptions = createRepo();
    const proofs = createRepo();
    wireStopTransactions(routes, routeRunStops, events, exceptions, proofs);

    const service = new RouteRunsService(routes, routeRunStops, assignments, events, exceptions, proofs, audit);
    const routeLevel = await service.createException(
      {
        routeId: 'route-1',
        code: 'WEATHER_DELAY',
        message: 'Storm cell approaching the service area',
      },
      { userId: 'dispatcher-1', organizationId: 'org-1', roles: ['DISPATCHER'] },
    );
    const stopLevel = await service.createException(
      {
        routeRunStopId: 'stop-1',
        code: 'ACCESS_ISSUE',
        message: 'Loading dock is blocked',
        details: { dock: 'B2' },
      },
      { userId: 'dispatcher-1', organizationId: 'org-1', roles: ['DISPATCHER'] },
    );
    const listed = await service.listExceptions('org-1');

    expect(routeLevel.exception.status).toBe('OPEN');
    expect(routeLevel.exception.routeId).toBe('route-1');
    expect(routeLevel.exception.routeRunStopId).toBeNull();
    expect(stopLevel.exception.status).toBe('OPEN');
    expect(stopLevel.exception.routeRunStopId).toBe('stop-1');
    expect(listed.exceptions).toHaveLength(2);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      entityType: 'exception',
      action: 'exception.created',
    }));
  });

  it('blocks dispatch when the route is missing critical readiness fields', async () => {
    const routeRunStops = createRepo([
      {
        id: 'stop-1',
        organizationId: 'org-1',
        routeId: 'route-missing-driver',
        jobId: 'job-1',
        jobStopId: 'job-stop-1',
        status: 'PENDING',
        stopSequence: 1,
      },
      {
        id: 'stop-2',
        organizationId: 'org-1',
        routeId: 'route-missing-vehicle',
        jobId: 'job-2',
        jobStopId: 'job-stop-2',
        status: 'PENDING',
        stopSequence: 1,
      },
    ]);
    const routes = createRepo([
      {
        id: 'route-missing-driver',
        organizationId: 'org-1',
        vehicleId: 'vehicle-1',
        driverId: null,
        status: 'planned',
        workflowStatus: 'planned',
      },
      {
        id: 'route-missing-vehicle',
        organizationId: 'org-1',
        vehicleId: null,
        driverId: 'driver-1',
        status: 'planned',
        workflowStatus: 'planned',
      },
      {
        id: 'route-no-stops',
        organizationId: 'org-1',
        vehicleId: 'vehicle-1',
        driverId: 'driver-1',
        status: 'planned',
        workflowStatus: 'planned',
      },
    ]);
    const exceptions = createRepo();
    wireReadinessTransactions(routes, routeRunStops, exceptions);
    const service = new RouteRunsService(
      routes,
      routeRunStops,
      createRepo(),
      createRepo(),
      exceptions,
      createRepo(),
      audit,
    );
    const actor = { userId: 'dispatcher-1', organizationId: 'org-1', roles: ['DISPATCHER'] };

    await expect(service.dispatchRoute('route-missing-driver', {}, actor)).rejects.toThrow(
      'Route is not ready to dispatch',
    );
    await expect(service.dispatchRoute('route-missing-vehicle', {}, actor)).rejects.toThrow(
      'Route is not ready to dispatch',
    );
    await expect(service.dispatchRoute('route-no-stops', {}, actor)).rejects.toThrow(
      'Route is not ready to dispatch',
    );
  });

  it.each([
    { name: 'simulated output', routeData: { data_quality: 'simulated', is_fallback: true } },
    { name: 'estimated matrix', routeData: { planner_diagnostics: { provenance: { matrix_mode: 'estimated', fallback_used: false } } } },
    { name: 'unverified planning provenance', routeData: { optimizer_provenance: { matrixMode: 'estimated', fallbackUsed: true } } },
    { name: 'missing legacy provenance', routeData: {} },
  ])('blocks $name at route-run dispatch and start without side effects', async ({ routeData }) => {
    const routes = createRepo([{
      id: 'route-1', organizationId: 'org-1', vehicleId: 'vehicle-1', driverId: 'driver-1',
      status: 'planned', workflowStatus: 'planned', routeData,
    }]);
    const stops = createRepo([{
      id: 'stop-1', organizationId: 'org-1', routeId: 'route-1',
      jobId: 'job-1', jobStopId: 'job-stop-1', status: 'PENDING', stopSequence: 1,
    }]);
    const messages = createRepo();
    routes.transactionRepositories.set(RouteRunMessage, messages);
    const exceptions = createRepo();
    wireReadinessTransactions(routes, stops, exceptions);
    const service = new RouteRunsService(
      routes, stops, createRepo(), createRepo(), exceptions, createRepo(), audit,
    );
    Object.assign(service, {
      routeRunMessages: messages,
      platformService: { dispatchWebhookEvent: jest.fn() },
      notificationsService: { createDelivery: jest.fn() },
    });
    const actor = { userId: 'dispatcher-1', organizationId: 'org-1', roles: ['DISPATCHER'] };
    audit.record.mockClear();

    await expect(service.dispatchRoute('route-1', { note: 'Do not send' }, actor)).rejects.toMatchObject({
      response: {
        blockers: expect.arrayContaining([
          expect.objectContaining({ code: 'ROUTE_QUALITY_NOT_DISPATCHABLE' }),
        ]),
      },
    });
    await expect(service.startRoute('route-1', actor)).rejects.toThrow('ROUTE_QUALITY_NOT_DISPATCHABLE');
    expect(routes.save).not.toHaveBeenCalled();
    expect(messages.save).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
    expect((service as any).platformService.dispatchWebhookEvent).not.toHaveBeenCalled();
    expect((service as any).notificationsService.createDelivery).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'missing driver', driverId: null, vehicleId: 'vehicle-1', withStop: true, exception: false,
      code: 'MISSING_DRIVER' },
    { name: 'missing vehicle', driverId: 'driver-1', vehicleId: null, withStop: true, exception: false,
      code: 'MISSING_VEHICLE' },
    { name: 'foreign vehicle', driverId: 'driver-1', vehicleId: 'vehicle-other', withStop: true, exception: false,
      code: 'VEHICLE_UNAVAILABLE' },
    { name: 'no stops', driverId: 'driver-1', vehicleId: 'vehicle-1', withStop: false, exception: false,
      code: 'NO_STOPS' },
    { name: 'open exception', driverId: 'driver-1', vehicleId: 'vehicle-1', withStop: true, exception: true,
      code: 'OPEN_EXCEPTION' },
  ])('does not start a route run with $name or emit side effects', async (caseValue) => {
    const routes = createRepo([{
      id: 'route-1', organizationId: 'org-1', driverId: caseValue.driverId,
      vehicleId: caseValue.vehicleId, status: 'assigned', workflowStatus: 'ready_for_dispatch',
      routeData: verifiedRouteData,
    }]);
    const stops = createRepo(caseValue.withStop ? [{ id: 'stop-1', routeId: 'route-1', organizationId: 'org-1' }] : []);
    const exceptions = createRepo(caseValue.exception ? [{
      id: 'exception-1', routeId: 'route-1', organizationId: 'org-1', status: 'OPEN',
      code: 'ACCESS_ISSUE', message: 'Dock blocked',
    }] : []);
    wireReadinessTransactions(routes, stops, exceptions);
    const webhook = jest.fn();
    const timedNotifications = jest.fn();
    const guardAudit = { record: jest.fn() } as any;
    const service = new RouteRunsService(routes, stops, createRepo(), createRepo(), exceptions,
      createRepo(), guardAudit);
    Object.assign(service, { platformService: { dispatchWebhookEvent: webhook },
      processRouteTimedNotifications: timedNotifications });

    await expect(service.startRoute('route-1', { organizationId: 'org-1', userId: 'dispatcher-1' }))
      .rejects.toMatchObject({ response: { blockers: expect.arrayContaining([
        expect.objectContaining({ code: caseValue.code }),
      ]) } });
    expect(routes.save).not.toHaveBeenCalled();
    expect(guardAudit.record).not.toHaveBeenCalled();
    expect(webhook).not.toHaveBeenCalled();
    expect(timedNotifications).not.toHaveBeenCalled();
  });

  it.each([
    { action: 'dispatch', blocker: 'NO_STOPS' },
    { action: 'start', blocker: 'NO_STOPS' },
    { action: 'dispatch', blocker: 'OPEN_EXCEPTION' },
    { action: 'start', blocker: 'OPEN_EXCEPTION' },
  ] as const)('uses transaction-current $blocker data for $action', async ({ action, blocker }) => {
    const routes = createRepo([{
      id: 'route-1', organizationId: 'org-1', driverId: 'driver-1', vehicleId: 'vehicle-1',
      status: 'planned', workflowStatus: 'planned', routeData: verifiedRouteData,
    }]);
    const staleStops = createRepo([{ id: 'stop-1', organizationId: 'org-1', routeId: 'route-1' }]);
    const currentStops = createRepo(blocker === 'NO_STOPS' ? [] : [{
      id: 'stop-1', organizationId: 'org-1', routeId: 'route-1',
    }]);
    const staleExceptions = createRepo();
    const currentExceptions = createRepo(blocker === 'OPEN_EXCEPTION' ? [{
      id: 'exception-1', organizationId: 'org-1', routeId: 'route-1', status: 'OPEN',
      code: 'ACCESS_ISSUE', message: 'Dock blocked',
    }] : []);
    routes.transactionRepositories.set(RouteRunStop, currentStops);
    routes.transactionRepositories.set(DispatchException, currentExceptions);
    const guardAudit = { record: jest.fn() } as any;
    const service = new RouteRunsService(routes, staleStops, createRepo(), createRepo(),
      staleExceptions, createRepo(), guardAudit);
    const actor = { organizationId: 'org-1', userId: 'dispatcher-1' };

    const operation = action === 'dispatch'
      ? service.dispatchRoute('route-1', {}, actor)
      : service.startRoute('route-1', actor);
    await expect(operation).rejects.toMatchObject({ response: { blockers: expect.arrayContaining([
      expect.objectContaining({ code: blocker }),
    ]) } });
    expect(routes.save).not.toHaveBeenCalled();
    expect(guardAudit.record).not.toHaveBeenCalled();
  });

  it('blocks dispatch while a route has an open exception', async () => {
    const routes = createRepo([
      {
        id: 'route-1',
        organizationId: 'org-1',
        vehicleId: 'vehicle-1',
        driverId: 'driver-1',
        status: 'planned',
        workflowStatus: 'planned',
      },
    ]);
    const routeRunStops = createRepo([
      {
        id: 'stop-1',
        organizationId: 'org-1',
        routeId: 'route-1',
        jobId: 'job-1',
        jobStopId: 'job-stop-1',
        status: 'PENDING',
        stopSequence: 1,
      },
    ]);
    const exceptions = createRepo([
      {
        id: 'exception-1',
        organizationId: 'org-1',
        routeId: 'route-1',
        status: 'OPEN',
        code: 'ACCESS_ISSUE',
        message: 'Dock is blocked',
      },
    ]);
    wireReadinessTransactions(routes, routeRunStops, exceptions);
    const service = new RouteRunsService(
      routes,
      routeRunStops,
      createRepo(),
      createRepo(),
      exceptions,
      createRepo(),
      audit,
    );

    await expect(
      service.dispatchRoute('route-1', {}, {
        userId: 'dispatcher-1',
        organizationId: 'org-1',
        roles: ['DISPATCHER'],
      }),
    ).rejects.toThrow('Route is not ready to dispatch');
  });

  it.each([
    { name: 'foreign tenant', driver: { id: 'driver-other', organizationId: 'org-2', employmentStatus: 'active' } },
    { name: 'inactive', driver: { id: 'driver-other', organizationId: 'org-1', employmentStatus: 'inactive' } },
  ])('blocks dispatch with a $name driver even when the route stores that ID', async ({ driver }) => {
    const routes = createRepo([{
      id: 'route-1', organizationId: 'org-1', vehicleId: 'vehicle-1', driverId: driver.id,
      status: 'planned', workflowStatus: 'planned', routeData: verifiedRouteData,
    }]);
    const stops = createRepo([{
      id: 'stop-1', organizationId: 'org-1', routeId: 'route-1',
      jobId: 'job-1', jobStopId: 'job-stop-1', status: 'PENDING', stopSequence: 1,
    }]);
    routes.transactionRepositories.set(Driver, createRepo([driver]));
    const exceptions = createRepo();
    wireReadinessTransactions(routes, stops, exceptions);
    const service = new RouteRunsService(
      routes, stops, createRepo(), createRepo(), exceptions, createRepo(), audit,
    );
    await expect(service.dispatchRoute('route-1', {}, {
      userId: 'dispatcher-1', organizationId: 'org-1', roles: ['DISPATCHER'],
    })).rejects.toMatchObject({
      response: { blockers: expect.arrayContaining([
        expect.objectContaining({ code: 'DRIVER_UNAVAILABLE' }),
      ]) },
    });
    expect(routes.save).not.toHaveBeenCalled();
  });

  it.each([
    { source: 'direct optimizer', routeData: verifiedRouteData },
    { source: 'published route plan', routeData: {
      optimizer_provenance: { type: 'OPTIMIZER_PROVENANCE', matrixMode: 'road_network', fallbackUsed: false },
    } },
  ])('marks a $source route as sent to driver without starting it and records an optional note', async ({ routeData }) => {
    const routes = createRepo([
      {
        id: 'route-1',
        organizationId: 'org-1',
        vehicleId: 'vehicle-1',
        driverId: 'driver-1',
        status: 'planned',
        workflowStatus: 'planned',
        actualStart: null,
        jobIds: ['job-1'],
        routeData: { ...routeData, cargoInputs: testCargoInputs(['job-1'], 'org-1') },
      },
    ]);
    const routeRunStops = createRepo([
      {
        id: 'stop-1',
        organizationId: 'org-1',
        routeId: 'route-1',
        jobId: 'job-1',
        jobStopId: 'job-stop-1',
        status: 'PENDING',
        stopSequence: 1,
      },
    ]);
    const messages = createRepo();
    routes.transactionRepositories.set(Job, createRepo([confirmedTestJob('job-1', 'org-1')]));
    routes.transactionRepositories.set(RouteRunMessage, messages);
    const exceptions = createRepo();
    wireReadinessTransactions(routes, routeRunStops, exceptions);
    const service = new RouteRunsService(
      routes,
      routeRunStops,
      createRepo(),
      createRepo(),
      exceptions,
      createRepo(),
      audit,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      messages,
    );

    const result = await service.dispatchRoute(
      'route-1',
      { note: 'Check in before backing into dock B.' },
      { userId: 'dispatcher-1', organizationId: 'org-1', roles: ['DISPATCHER'] },
    );
    const savedMessages = await messages.find();

    expect(result.routeRun.status).toBe('assigned');
    expect(result.routeRun.workflowStatus).toBe('ready_for_dispatch');
    expect(result.routeRun.actualStart).toBeNull();
    expect(result.routeRun.dispatchedAt).toBeInstanceOf(Date);
    expect(result.routeRun.dispatchedByUserId).toBe('dispatcher-1');
    expect(result.routeRun.dispatchNote).toBe('Check in before backing into dock B.');
    expect(savedMessages).toHaveLength(1);
    expect(savedMessages[0]).toEqual(
      expect.objectContaining({
        routeId: 'route-1',
        senderRole: 'DISPATCH',
        body: 'Check in before backing into dock B.',
      }),
    );
  });

  it('assigns a driver whose current vehicle matches the solved vehicle', async () => {
    const routes = createRepo([
      {
        id: 'route-1',
        organizationId: 'org-1',
        vehicleId: 'vehicle-1',
        driverId: null,
        status: 'planned',
        workflowStatus: 'planned',
        jobIds: ['job-1'],
        routeData: { ...verifiedRouteData, cargoInputs: testCargoInputs(['job-1'], 'org-1') },
      },
    ]);
    const drivers = createRepo([
      {
        id: 'driver-1',
        organizationId: 'org-1',
        currentVehicleId: 'vehicle-1',
      },
    ]);
    const assignments = createRepo();
    routes.transactionRepositories.set(RouteAssignment, assignments);
    routes.transactionRepositories.set(Driver, drivers);
    const service = new RouteRunsService(
      routes,
      createRepo(),
      assignments,
      createRepo(),
      createRepo(),
      createRepo(),
      audit,
      drivers,
      createRepo([{ id: 'vehicle-1', organizationId: 'org-1' }]),
    );

    const result = await service.reassign(
      'route-1',
      { driverId: 'driver-1', reason: 'dispatch card assignment' },
      { userId: 'dispatcher-1', organizationId: 'org-1', roles: ['DISPATCHER'] },
    );

    expect(result.routeRun.driverId).toBe('driver-1');
    expect(result.routeRun.vehicleId).toBe('vehicle-1');
    expect(assignments.save).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['explicit smaller truck', 'assigned', 'vehicle-1', { vehicleId: 'small' }],
    ['implicit driver truck', 'assigned', 'vehicle-1', { driverId: 'driver-2' }],
    ['truck missing after deletion', 'planned', null, { driverId: 'driver-2' }],
    ['truck with adequate capacity but no solve', 'planned', 'vehicle-1', { vehicleId: 'large' }],
    ['active truck swap', 'in_progress', 'vehicle-1', { vehicleId: 'small' }],
  ] as const)('requires a new solve before a vehicle change: %s', async (_, status, vehicleId, change) => {
    const route = {
      id: 'route-1', organizationId: 'org-1', driverId: 'driver-1', vehicleId, status,
      jobIds: ['job-1'], routeData: { ...verifiedRouteData, cargoInputs: testCargoInputs(['job-1'], 'org-1') },
    };
    const original = structuredClone(route);
    const routes = createRepo([route]);
    const assignments = createRepo();
    const drivers = createRepo([
      { id: 'driver-1', organizationId: 'org-1' },
      { id: 'driver-2', organizationId: 'org-1', currentVehicleId: 'small' },
    ]);
    const vehicles = createRepo([
      { id: 'vehicle-1', organizationId: 'org-1', capacityWeightKg: 500 },
      { id: 'small', organizationId: 'org-1', capacityWeightKg: 100 },
      { id: 'large', organizationId: 'org-1', capacityWeightKg: 1000 },
    ]);
    routes.transactionRepositories.set(RouteAssignment, assignments);
    routes.transactionRepositories.set(Driver, drivers);
    routes.transactionRepositories.set(Vehicle, vehicles);
    const service = new RouteRunsService(routes, createRepo(), assignments, createRepo(),
      createRepo(), createRepo(), audit, drivers, vehicles);

    await expect(service.reassign(route.id, change, { organizationId: 'org-1', roles: ['DISPATCHER'] }))
      .rejects.toMatchObject({ response: { code: 'ROUTE_VEHICLE_REQUIRES_REOPTIMIZATION' } });
    expect(route).toEqual(original);
    expect(routes.save).not.toHaveBeenCalled();
    expect(assignments.save).not.toHaveBeenCalled();
  });

  it('blocks reassignment of a legacy route without optimizer evidence before writes', async () => {
    const routes = createRepo([{
      id: 'route-legacy', organizationId: 'org-1', status: 'planned',
      vehicleId: 'vehicle-1', driverId: 'driver-1', routeData: {},
    }]);
    const assignments = createRepo();
    const service = new RouteRunsService(
      routes, createRepo(), assignments, createRepo(), createRepo(), createRepo(), audit,
    );

    await expect(service.reassign('route-legacy', { driverId: 'driver-2' }, {
      userId: 'dispatcher-1', organizationId: 'org-1', roles: ['DISPATCHER'],
    })).rejects.toThrow('ROUTE_QUALITY_NOT_DISPATCHABLE');
    expect(routes.save).not.toHaveBeenCalled();
    expect(assignments.save).not.toHaveBeenCalled();
  });

  it('creates branded public tracking links and scopes driver manifests to the authenticated driver', async () => {
    const routes = createRepo([
      {
        id: 'route-1',
        organizationId: 'org-1',
        status: 'assigned',
        workflowStatus: 'ready_for_dispatch',
        vehicleId: 'vehicle-1',
        driverId: 'driver-1',
        jobCount: 2,
      },
      {
        id: 'route-2',
        organizationId: 'org-1',
        status: 'assigned',
        workflowStatus: 'ready_for_dispatch',
        vehicleId: 'vehicle-2',
        driverId: 'driver-2',
        jobCount: 1,
      },
    ]);
    const routeRunStops = createRepo([
      {
        id: 'stop-1',
        organizationId: 'org-1',
        routeId: 'route-1',
        jobId: 'job-1',
        jobStopId: 'job-stop-1',
        status: 'PENDING',
        stopSequence: 1,
      },
      {
        id: 'stop-2',
        organizationId: 'org-1',
        routeId: 'route-1',
        jobId: 'job-2',
        jobStopId: 'job-stop-2',
        status: 'PENDING',
        stopSequence: 2,
      },
    ]);
    const assignments = createRepo();
    const events = createRepo();
    const exceptions = createRepo();
    const proofs = createRepo();
    const drivers = createRepo([
      {
        id: 'driver-1',
        organizationId: 'org-1',
        email: 'driver@example.com',
        firstName: 'Ava',
        lastName: 'Stone',
        phone: '555-0100',
        currentVehicleId: 'vehicle-1',
      },
    ]);
    const vehicles = createRepo([
      {
        id: 'vehicle-1',
        make: 'Ford',
        model: 'Transit',
        licensePlate: 'ABC-123',
        status: 'in_use',
      },
    ]);
    const telemetry = createRepo([
      {
        id: 'telemetry-1',
        vehicleId: 'vehicle-1',
        vehicle: { organizationId: 'org-1' },
        location: { lat: 39.75, lng: -104.99 },
        speed: 17,
        heading: 92,
        timestamp: new Date('2026-04-21T18:15:00.000Z'),
      },
    ]);
    const organizations = createRepo([
      {
        id: 'org-1',
        name: 'Acme Routing',
        slug: 'acme-routing',
        settings: {
          branding: {
            brandName: 'Acme Routing',
            trackingHeadline: 'Your order is on the move',
          },
        },
      },
    ]);
    const jobs = createRepo([
      {
        id: 'job-1',
        organizationId: 'org-1',
        customerName: 'Northside Receiving',
        routingRequirements: {
          site: {
            accessCodeConfigured: true,
            accessCodeEncrypted: { version: 1, algorithm: 'aes-256-gcm' },
          },
        },
      },
      { id: 'job-2', organizationId: 'org-1' },
    ]);
    const jobStops = createRepo([
      {
        id: 'job-stop-1',
        jobId: 'job-1',
        organizationId: 'org-1',
        address: '100 Secure Dock Way',
      },
      { id: 'job-stop-2', jobId: 'job-2', organizationId: 'org-1' },
    ]);
    const accessCodes = {
      reveal: jest.fn((requirements: any) =>
        requirements?.site?.accessCodeEncrypted ? '4821' : null,
      ),
    } as any;
    const jwtService = {
      signAsync: jest.fn(async () => 'signed-token'),
      verifyAsync: jest.fn(async () => ({
        kind: 'public-tracking',
        routeId: 'route-1',
        organizationId: 'org-1',
        exp: Math.floor(new Date('2026-04-28T18:15:00.000Z').getTime() / 1000),
      })),
    } as any;

    const service = new RouteRunsService(
      routes,
      routeRunStops,
      assignments,
      events,
      exceptions,
      proofs,
      audit,
      drivers,
      vehicles,
      telemetry,
      organizations,
      jwtService,
      undefined,
      undefined,
      undefined,
      jobs,
      jobStops,
      undefined,
      accessCodes,
    );

    // The manifest now performs every database read on its service-state lock's
    // transaction connection, including driver, stop, proof, and presentation reads.
    routes.transactionRepositories.set(Driver, drivers);
    routes.transactionRepositories.set(Vehicle, vehicles);
    routes.transactionRepositories.set(RouteRunStop, routeRunStops);
    routes.transactionRepositories.set(ProofArtifact, proofs);
    routes.transactionRepositories.set(Job, jobs);
    routes.transactionRepositories.set(JobStop, jobStops);

    wireLifetimeFixture(service, routes);
    const shareLink = await service.createPublicTrackingLink('route-1', {
      userId: 'dispatcher-1',
      organizationId: 'org-1',
      roles: ['DISPATCHER'],
    });
    const publicTracking = await service.getPublicTracking(shareLink.token);
    const manifest = await service.getDriverManifest({
      userId: 'user-1',
      email: 'driver@example.com',
      organizationId: 'org-1',
      roles: ['DRIVER'],
    });
    const viewerDetail = await service.detail('route-1', {
      userId: 'viewer-1',
      organizationId: 'org-1',
      roles: ['VIEWER'],
    });
    const ownerDetail = await service.detail('route-1', {
      userId: 'owner-1',
      organizationId: 'org-1',
      roles: ['OWNER'],
    });

    expect(shareLink.url).toContain('/track/signed-token');
    expect(publicTracking.organization.branding.brandName).toBe('Acme Routing');
    expect(publicTracking.latestTelemetry).toEqual(
      expect.objectContaining({
        latitude: 39.75,
        longitude: -104.99,
      }),
    );
    expect(JSON.stringify(publicTracking)).not.toContain('ABC-123');
    expect(JSON.stringify(publicTracking)).not.toContain('driver@example.com');
    expect(JSON.stringify(publicTracking)).not.toContain('Internal');
    expect(manifest.routes).toHaveLength(1);
    expect(manifest.routes[0].routeRun.id).toBe('route-1');
    expect(manifest.routes[0].latestTelemetry).toBeNull();
    // Rescheduled is a recorded outcome for this run, not a new delivery or a
    // pending driver action. The job's follow-up lifecycle is separate.
    await routeRunStops.update({ id: 'stop-1' }, { status: 'RESCHEDULED' });
    const remaining = await service.getDriverManifest({ userId: 'user-1', email: 'driver@example.com', organizationId: 'org-1', roles: ['DRIVER'] });
    expect(remaining.routes[0].nextStop?.id).toBe('stop-2');
    expect(remaining.routes[0].progress).toMatchObject({ completedStops: 1, remainingStops: 1 });
    await routeRunStops.update({ id: 'stop-2' }, { status: 'SERVICED' });
    const closed = await service.getDriverManifest({ userId: 'user-1', email: 'driver@example.com', organizationId: 'org-1', roles: ['DRIVER'] });
    expect(closed.routes[0].nextStop).toBeNull();
    expect(closed.routes[0].progress).toMatchObject({ completedStops: 2, remainingStops: 0 });
    expect(manifest.routes[0].stops[0].presentation.access.code).toBe('4821');
    expect(viewerDetail.stops[0].presentation.access).toBeNull();
    expect(ownerDetail.stops[0].presentation.access.code).toBe('4821');
    expect(accessCodes.reveal).toHaveBeenCalled();
    await expect(
      service.detail('route-2', {
        userId: 'user-1',
        email: 'driver@example.com',
        organizationId: 'org-1',
        roles: ['DRIVER'],
      }),
    ).rejects.toThrow('Route run not found: route-2');
  });

  it('supports route-run messages with role read receipts and driver route isolation', async () => {
    const routes = createRepo([
      {
        id: 'route-1',
        organizationId: 'org-1',
        driverId: 'driver-1',
        status: 'in_progress',
        workflowStatus: 'in_progress',
      },
      {
        id: 'route-2',
        organizationId: 'org-1',
        driverId: 'driver-2',
        status: 'in_progress',
        workflowStatus: 'in_progress',
      },
    ]);
    const routeRunStops = createRepo([
      {
        id: 'stop-1',
        organizationId: 'org-1',
        routeId: 'route-1',
        jobId: 'job-1',
        jobStopId: 'job-stop-1',
        status: 'ARRIVED',
        stopSequence: 1,
      },
      {
        id: 'stop-2',
        organizationId: 'org-1',
        routeId: 'route-2',
        jobId: 'job-2',
        jobStopId: 'job-stop-2',
        status: 'PENDING',
        stopSequence: 1,
      },
    ]);
    const assignments = createRepo();
    const events = createRepo();
    const exceptions = createRepo();
    const proofs = createRepo();
    const messages = createRepo();
    routes.transactionRepositories.set(RouteRunStop, routeRunStops);
    routes.transactionRepositories.set(RouteRunMessage, messages);
    const drivers = createRepo([
      {
        id: 'driver-1',
        organizationId: 'org-1',
        email: 'driver@example.com',
        firstName: 'Ava',
        lastName: 'Stone',
        phone: '555-0100',
      },
    ]);
    routes.transactionRepositories.set(Driver, drivers);
    const service = new RouteRunsService(
      routes,
      routeRunStops,
      assignments,
      events,
      exceptions,
      proofs,
      audit,
      drivers,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      messages,
    );

    const dispatcherActor = {
      userId: 'dispatcher-1',
      organizationId: 'org-1',
      roles: ['DISPATCHER'],
    };
    const driverActor = {
      userId: 'driver-user-1',
      email: 'driver@example.com',
      organizationId: 'org-1',
      roles: ['DRIVER'],
    };
    const mixedViewerDriverActor = { ...driverActor, roles: ['VIEWER', 'DRIVER'] };

    const sent = await service.createRouteMessage(
      'route-1',
      { body: 'Call me after the dock clears.', routeRunStopId: 'stop-1' },
      dispatcherActor,
    );
    expect(sent.message.senderRole).toBe('DISPATCH');
    expect(sent.message.readByDispatchAt).toBeTruthy();

    const driverUnread = await service.listRouteMessages('route-1', driverActor);
    expect(driverUnread.unreadCount).toBe(1);

    const driverRead = await service.markRouteMessagesRead('route-1', [sent.message.id], driverActor);
    expect(driverRead.unreadCount).toBe(0);
    expect(driverRead.messages[0].readByDriverAt).toBeTruthy();

    await service.createRouteMessage(
      'route-1',
      { body: 'Copy, heading there now.' },
      driverActor,
    );
    const dispatcherUnread = await service.listRouteMessages('route-1', dispatcherActor);
    expect(dispatcherUnread.unreadCount).toBe(1);

    await expect(service.listRouteMessages('route-2', driverActor)).rejects.toThrow(
      'Route run not found: route-2',
    );
    await expect(service.listRouteMessages('route-2', mixedViewerDriverActor)).rejects.toThrow(
      'Route run not found: route-2',
    );
    await expect(service.markArrived('stop-2', mixedViewerDriverActor)).rejects.toThrow(
      'Route run not found: route-2',
    );
    await expect(service.addProof('stop-2', {
      type: 'SIGNATURE', uri: 'inline-signature', metadata: {
        signerName: 'Synthetic recipient', strokes: [[{ x: 0.1, y: 0.2 }, { x: 0.2, y: 0.3 }]],
      },
    }, mixedViewerDriverActor)).rejects.toThrow('Route run not found: route-2');
    await expect(service.createRouteMessage('route-2', { body: 'Unauthorized dispatch message' },
      mixedViewerDriverActor)).rejects.toThrow('Route run not found: route-2');
    const mixedMessage = await service.createRouteMessage('route-1',
      { body: 'Assigned driver checking in.' }, mixedViewerDriverActor);
    expect(mixedMessage.message.senderRole).toBe('DRIVER');
    expect(messages.save).toHaveBeenCalledTimes(4);
  });

  it('requires signature proof before departing a proof-required stop', async () => {
    const routes = createRepo([
      {
        id: 'route-1',
        organizationId: 'org-1',
        driverId: 'driver-1',
        status: 'in_progress',
        workflowStatus: 'in_progress',
      },
    ]);
    const routeRunStops = createRepo([
      {
        id: 'stop-1',
        organizationId: 'org-1',
        routeId: 'route-1',
        jobId: 'job-1',
        jobStopId: 'job-stop-1',
        status: 'ARRIVED',
        stopSequence: 1,
        proofRequired: true,
      },
    ]);
    const assignments = createRepo();
    const events = createRepo();
    const exceptions = createRepo();
    const proofs = createRepo();
    wireStopTransactions(routes, routeRunStops, events, exceptions, proofs);
    const service = new RouteRunsService(
      routes,
      routeRunStops,
      assignments,
      events,
      exceptions,
      proofs,
      audit,
    );
    const actor = { userId: 'dispatcher-1', organizationId: 'org-1', roles: ['DISPATCHER'] };

    await expect(service.markServiced('stop-1', actor)).rejects.toThrow(
      'Signature proof is required before departing this stop',
    );

    await proofs.save(proofs.create({
      id: 'legacy-signature', organizationId: 'org-1', routeRunStopId: 'stop-1',
      type: 'SIGNATURE', uri: 'inline-signature', metadata: { signerName: 'Legacy signer' },
    }));
    await expect(service.markServiced('stop-1', actor)).rejects.toThrow(
      'Signature proof is required before departing this stop',
    );
    for (const metadata of [
      { signerName: 'Jordan Receiver' },
      { signerName: 'Jordan Receiver', strokes: [null] },
      { signerName: 'Jordan Receiver', strokes: [[null]] },
      { signerName: 'Jordan Receiver', strokes: [[{ x: 0.1, y: 0.2 }]] },
      { signerName: 'Jordan Receiver', strokes: [[{ x: 0.1, y: 0.2 }, { x: 0.1, y: 0.2 }]] },
      { signerName: 'Jordan Receiver', strokes: [[{ x: 0.1, y: 0.2 }, { x: 2, y: 0.3 }]] },
      { signerName: 'Jordan Receiver', strokes: [Array.from({ length: 1025 }, (_, index) =>
        ({ x: index % 2 ? 0.1 : 0.2, y: 0.3 }))] },
    ]) {
      await expect(service.addProof('stop-1', {
        type: 'SIGNATURE', uri: 'inline-signature', metadata,
      }, actor)).rejects.toThrow('Signature proof requires a valid drawn trace');
    }
    expect((await proofs.find()).map((proof: any) => proof.id)).toEqual(['legacy-signature']);
    expect(await events.find()).toEqual([]);

    const signature = await service.addProof(
      'stop-1',
      {
        type: 'SIGNATURE',
        uri: 'inline-signature',
        metadata: {
          signerName: 'Jordan Receiver',
          capturedAt: '2026-05-06T18:15:00.000Z',
          strokes: [[{ x: 0.1, y: 0.2 }, { x: 0.2, y: 0.3 }]],
        },
      },
      actor,
    );
    expect(signature.proof.type).toBe('SIGNATURE');
    expect(signature.proof.uri).toBe('inline-signature');

    const departed = await service.markServiced('stop-1', actor);
    expect(departed.stop.status).toBe('SERVICED');
  });

  it('rejects invalid public tracking tokens with a BadRequestException', async () => {
    const jwtService = {
      verifyAsync: jest.fn(async () => {
        throw new Error('bad token');
      }),
    } as any;
    const service = new RouteRunsService(
      createRepo(),
      createRepo(),
      createRepo(),
      createRepo(),
      createRepo(),
      createRepo(),
      audit,
      undefined,
      undefined,
      undefined,
      undefined,
      jwtService,
    );

    await expect(service.getPublicTracking('not-a-jwt')).rejects.toThrow(
      'Invalid tracking token',
    );
  });

  it('rejects overlong public tracking tokens before attempting verification', async () => {
    const jwtService = {
      verifyAsync: jest.fn(async () => ({
        kind: 'public-tracking',
        routeId: 'route-1',
        organizationId: 'org-1',
      })),
    } as any;
    const service = new RouteRunsService(
      createRepo(),
      createRepo(),
      createRepo(),
      createRepo(),
      createRepo(),
      createRepo(),
      audit,
      undefined,
      undefined,
      undefined,
      undefined,
      jwtService,
    );

    await expect(
      service.getPublicTracking('a'.repeat(6000)),
    ).rejects.toThrow('Invalid tracking token');
    expect(jwtService.verifyAsync).not.toHaveBeenCalled();
  });

  it('does not expose vehicles from other organizations on public tracking payloads', async () => {
    const routes = createRepo([
      {
        id: 'route-1',
        organizationId: 'org-1',
        vehicleId: 'vehicle-1',
      },
    ]);
    const vehicles = createRepo([
      {
        id: 'vehicle-1',
        organizationId: 'org-2',
        make: 'Ford',
        model: 'Transit',
        licensePlate: 'ABC-123',
        status: 'in_use',
      },
    ]);
    const jwtService = {
      verifyAsync: jest.fn(async () => ({
        kind: 'public-tracking',
        routeId: 'route-1',
        organizationId: 'org-1',
        exp: Math.floor(new Date('2026-05-08T18:15:00.000Z').getTime() / 1000),
      })),
    } as any;

    const service = new RouteRunsService(
      routes,
      createRepo(),
      createRepo(),
      createRepo(),
      createRepo(),
      createRepo(),
      audit,
      undefined,
      vehicles,
      undefined,
      undefined,
      jwtService,
    );

    wireLifetimeFixture(service, routes);
    const tracking = await service.getPublicTracking('signed-token');
    expect(tracking.vehicle).toBeNull();
  });

  it('returns only minimized customer-safe fields for public tracking', async () => {
    const routes = createRepo([
      {
        id: 'route-12345678',
        organizationId: 'org-1',
        vehicleId: 'vehicle-1',
        status: 'in_progress',
        workflowStatus: 'IN_PROGRESS',
        jobCount: 1,
        routeData: { internalNote: 'do not leak' },
      },
    ]);
    const routeRunStops = createRepo([
      {
        id: 'stop-private-id',
        organizationId: 'org-1',
        routeId: 'route-12345678',
        jobId: 'job-private-id',
        jobStopId: 'job-stop-private-id',
        stopSequence: 1,
        status: 'DISPATCHED',
        notes: 'gate code 1234',
      },
    ]);
    const vehicles = createRepo([
      {
        id: 'vehicle-1',
        organizationId: 'org-1',
        make: 'Ford',
        model: 'Transit',
        licensePlate: 'SECRET-PLATE',
        status: 'in_use',
      },
    ]);
    const jwtService = {
      verifyAsync: jest.fn(async () => ({
        kind: 'public-tracking',
        routeId: 'route-12345678',
        organizationId: 'org-1',
        exp: Math.floor(new Date('2026-05-08T18:15:00.000Z').getTime() / 1000),
      })),
    } as any;

    const service = new RouteRunsService(
      routes,
      routeRunStops,
      createRepo(),
      createRepo(),
      createRepo(),
      createRepo(),
      audit,
      undefined,
      vehicles,
      undefined,
      undefined,
      jwtService,
    );

    wireLifetimeFixture(service, routes);
    const tracking = await service.getPublicTracking('signed-token');
    const serialized = JSON.stringify(tracking);

    expect(tracking.routeRun.id).toBe('public-route');
    expect(tracking.stops[0]).toEqual(
      expect.objectContaining({
        id: 'public-stop-1',
        stopSequence: 1,
        status: 'DISPATCHED',
      }),
    );
    expect(serialized).not.toContain('SECRET-PLATE');
    expect(serialized).not.toContain('gate code');
    expect(serialized).not.toContain('job-private-id');
    expect(serialized).not.toContain('internalNote');
  });
});
