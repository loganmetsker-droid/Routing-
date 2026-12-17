import { DataSource } from 'typeorm';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createHmac, randomUUID } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';

const url = process.env.TROVAN6_TEST_DATABASE_URL;

describe.skipIf(!url)('Webhook configuration survives concurrent delivery', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (path: string) => require(join(process.cwd(), 'dist/backend/src', path));
  const schema = 'trovan6_webhook_configuration';
  let db: DataSource;
  let ApiKey: any; let Endpoint: any; let Delivery: any; let Organization: any;
  let ServiceAccess: any; let PlatformService: any;
  let entities: any[];
  beforeAll(async () => {
    const target = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) ||
        !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname)) {
      throw new Error('Use an isolated local trovan6_audit_* database only');
    }
    if (process.env.NODE_ENV !== 'test') throw new Error('Loopback webhook tests require NODE_ENV=test');
    ApiKey = compiled('modules/platform/entities/api-key.entity.js').ApiKey;
    Endpoint = compiled('modules/platform/entities/webhook-endpoint.entity.js').WebhookEndpoint;
    Delivery = compiled('modules/platform/entities/webhook-delivery.entity.js').WebhookDelivery;
    Organization = compiled('modules/organizations/entities/organization.entity.js').Organization;
    ServiceAccess = compiled('modules/organizations/entities/organization-service-access.entity.js').OrganizationServiceAccess;
    PlatformService = compiled('modules/platform/platform.service.js').PlatformService;
    entities = [ApiKey, Endpoint, Delivery, Organization, ServiceAccess];
    db = new DataSource({ type: 'postgres', url, schema, entities });
    await db.initialize();
    // This schema belongs only to this guarded disposable test database. A
    // prior aborted run must not leave PENDING sends for the next worker test.
    await db.query('DROP SCHEMA IF EXISTS trovan6_webhook_configuration CASCADE');
    await db.query('CREATE SCHEMA IF NOT EXISTS trovan6_webhook_configuration');
    await db.synchronize();
  });
  afterAll(async () => { if (db?.isInitialized) await db.destroy(); });

  function service(connection = db, endpoints = connection.getRepository(Endpoint)) {
    return new PlatformService(connection.getRepository(ApiKey), endpoints,
      connection.getRepository(Delivery), { get: (_: string, fallback: unknown) => fallback });
  }

  for (const operation of ['edit', 'rotate']) {
    it(`${operation} changes only its owned fields when another operator updates configuration`, async () => {
      const organizationId = randomUUID();
      const endpoint = await db.getRepository(Endpoint).save({
        organizationId, name: 'Synthetic settings', url: 'https://example.com/synthetic',
        signingSecret: 'synthetic-original-secret', subscribedEvents: ['*'], status: 'ACTIVE',
      });
      const fresh = new DataSource({ type: 'postgres', url, schema, entities });
      await fresh.initialize();
      const timestamp = new Date('2026-09-21T12:00:00Z');
      let interleaved = false;
      const repo = db.getRepository(Endpoint);
      const intercepted = new Proxy(repo, {
        get(target, property) {
          if (property === 'findOne') return async (options: any) => {
            const snapshot = await target.findOne(options);
            if (!interleaved) {
              interleaved = true;
              await fresh.getRepository(Endpoint).update({ id: endpoint.id }, {
                status: 'PAUSED', signingSecret: 'synthetic-concurrent-secret', lastDeliveryAt: timestamp,
              });
            }
            return snapshot;
          };
          const value = Reflect.get(target, property);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      try {
        const result = operation === 'edit'
          ? await service(db, intercepted).updateWebhookEndpoint(endpoint.id, organizationId, { name: 'Edited name' })
          : await service(db, intercepted).rotateWebhookSigningSecret(endpoint.id, organizationId);
        const stored = await fresh.getRepository(Endpoint).findOneByOrFail({ id: endpoint.id });
        expect(stored).toMatchObject({ status: 'PAUSED', lastDeliveryAt: timestamp });
        if (operation === 'edit') expect(stored).toMatchObject({ name: 'Edited name', signingSecret: 'synthetic-concurrent-secret' });
        else {
          expect(stored.signingSecret).toBe(result.signingSecret);
          expect(stored.signingSecret).not.toBe('synthetic-original-secret');
          expect(result.webhook.status).toBe('PAUSED');
        }
      } finally { await fresh.destroy(); }
    });
  }

  for (const change of ['pause', 'retarget'] as const) {
    it(`does not send to the old receiver when ${change} commits before the body send`, async () => {
      let requests = 0;
      const server = createServer((request, response) => {
        requests += 1;
        request.resume();
        response.writeHead(204).end();
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const receiverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/old`;
      const organizationId = randomUUID();
      const writer = db.createQueryRunner();
      let attempt: Promise<any> | undefined;
      let senderPid: number | undefined;
      let endpointReadResolved = false;
      let signalEndpointRead!: () => void;
      const endpointReadStarted = new Promise<void>((resolve) => { signalEndpointRead = resolve; });
      const deliveries = db.getRepository(Delivery);
      // Observe the actual transaction-scoped endpoint read, rather than
      // treating an unsettled send as evidence that it reached the row lock.
      const observedDeliveries = new Proxy(deliveries, {
        get(target, property) {
          if (property === 'manager') return new Proxy(target.manager, {
            get(baseManager, managerProperty) {
              if (managerProperty === 'transaction') return (work: (manager: any) => Promise<any>) =>
                baseManager.transaction(async (manager) => work(new Proxy(manager, {
                  get(transactionManager, transactionProperty) {
                    if (transactionProperty === 'getRepository') return (entity: any) => {
                      const repository = transactionManager.getRepository(entity);
                      if (entity !== Endpoint) return repository;
                      return new Proxy(repository, {
                        get(endpointRepository, repositoryProperty) {
                          if (repositoryProperty === 'findOne') return async (options: any) => {
                            senderPid = Number((await transactionManager.query('SELECT pg_backend_pid() AS pid'))[0].pid);
                            signalEndpointRead();
                            try { return await endpointRepository.findOne(options); }
                            finally { endpointReadResolved = true; }
                          };
                          const value = Reflect.get(endpointRepository, repositoryProperty);
                          return typeof value === 'function' ? value.bind(endpointRepository) : value;
                        },
                      });
                    };
                    const value = Reflect.get(transactionManager, transactionProperty);
                    return typeof value === 'function' ? value.bind(transactionManager) : value;
                  },
                })));
              const value = Reflect.get(baseManager, managerProperty);
              return typeof value === 'function' ? value.bind(baseManager) : value;
            },
          });
          const value = Reflect.get(target, property);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      try {
        await db.getRepository(Organization).save({
          id: organizationId, name: 'Webhook endpoint race tenant', slug: `webhook-${organizationId}`,
        });
        const endpoint = await db.getRepository(Endpoint).save({
          organizationId, name: 'Old receiver', url: receiverUrl,
          signingSecret: 'synthetic-old-secret', subscribedEvents: ['job.updated'], status: 'ACTIVE',
        });
        const delivery = await db.getRepository(Delivery).save({
          organizationId, endpointId: endpoint.id, eventType: 'job.updated',
          status: 'PENDING', attempts: 1, payload: { synthetic: true },
          leaseToken: randomUUID(), leaseExpiresAt: new Date(Date.now() + 30_000),
        });
        await writer.connect();
        await writer.startTransaction();
        await writer.manager.getRepository(Endpoint).findOne({
          where: { id: endpoint.id, organizationId }, lock: { mode: 'pessimistic_write' },
        });
        const writerPid = Number((await writer.query('SELECT pg_backend_pid() AS pid'))[0].pid);

        attempt = (new PlatformService(db.getRepository(ApiKey), db.getRepository(Endpoint),
          observedDeliveries, { get: (_: string, fallback: unknown) => fallback }) as any)
          .runWebhookAttempt(delivery, endpoint, 'dispatch');
        let readTimeout!: ReturnType<typeof setTimeout>;
        await Promise.race([
          endpointReadStarted,
          new Promise<never>((_, reject) => {
            readTimeout = setTimeout(() => reject(new Error('Sender did not reach endpoint read')), 3000);
          }),
        ]);
        clearTimeout(readTimeout);
        let blockedByWriter = false;
        const deadline = Date.now() + 3000;
        while (!endpointReadResolved && Date.now() < deadline) {
          const [{ blockers }] = await db.query('SELECT pg_blocking_pids($1::int) AS blockers', [senderPid]);
          if (blockers.includes(writerPid)) { blockedByWriter = true; break; }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(blockedByWriter).toBe(true);
        expect(requests).toBe(0);

        await writer.manager.getRepository(Endpoint).update({ id: endpoint.id, organizationId },
          change === 'pause' ? { status: 'PAUSED' } : { url: `${receiverUrl}/new` });
        await writer.commitTransaction();
        const result = await attempt;
        expect(result).toMatchObject({ status: 'SKIPPED', attempts: 1 });
        expect(requests).toBe(0);
      } finally {
        if (writer.isTransactionActive) await writer.rollbackTransaction();
        if (!writer.isReleased) await writer.release();
        await attempt?.catch(() => undefined);
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  }

  it('holds a pause behind a send that already reached the body-send boundary', async () => {
    const transport = compiled('common/http/outbound-webhook-transport.util.js');
    const originalPrepare = transport.preparePinnedWebhook;
    let releaseBody!: () => void;
    const bodySent = new Promise<void>((resolve) => { releaseBody = resolve; });
    let signalStarted!: () => void;
    const sendStarted = new Promise<void>((resolve) => { signalStarted = resolve; });
    transport.preparePinnedWebhook = async () => () => {
      signalStarted();
      return { sent: bodySent, response: Promise.resolve(new Response(null, { status: 204 })) };
    };
    const organizationId = randomUUID();
    const writer = db.createQueryRunner();
    let attempt: Promise<any> | undefined;
    let pause: Promise<unknown> | undefined;
    try {
      await db.getRepository(Organization).save({
        id: organizationId, name: 'Send-first webhook tenant', slug: `webhook-${organizationId}`,
      });
      const endpoint = await db.getRepository(Endpoint).save({
        organizationId, name: 'Send-first receiver', url: 'https://example.com/receiver',
        signingSecret: 'synthetic-signing-secret', subscribedEvents: ['job.updated'], status: 'ACTIVE',
      });
      const delivery = await db.getRepository(Delivery).save({
        organizationId, endpointId: endpoint.id, eventType: 'job.updated',
        status: 'PENDING', attempts: 1, payload: { synthetic: true },
        leaseToken: randomUUID(), leaseExpiresAt: new Date(Date.now() + 30_000),
      });
      attempt = (service() as any).runWebhookAttempt(delivery, endpoint, 'dispatch');
      let sendTimeout!: ReturnType<typeof setTimeout>;
      await Promise.race([sendStarted, new Promise<never>((_, reject) => {
        sendTimeout = setTimeout(() => reject(new Error('Sender did not start body send')), 3000);
      })]);
      clearTimeout(sendTimeout);
      await writer.connect();
      const writerPid = Number((await writer.query('SELECT pg_backend_pid() AS pid'))[0].pid);
      pause = writer.manager.getRepository(Endpoint).update({ id: endpoint.id, organizationId }, { status: 'PAUSED' });
      let pauseSettled = false;
      void pause.then(() => { pauseSettled = true; }, () => { pauseSettled = true; });
      let blockedBySend = false;
      const deadline = Date.now() + 3000;
      while (!pauseSettled && Date.now() < deadline) {
        const [{ blockers }] = await db.query('SELECT pg_blocking_pids($1::int) AS blockers', [writerPid]);
        if (blockers.length > 0) { blockedBySend = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(blockedBySend).toBe(true);
      releaseBody();
      await pause;
      expect(await attempt).toMatchObject({ status: 'DELIVERED', attempts: 1 });
      expect(await db.getRepository(Endpoint).findOneByOrFail({ id: endpoint.id }))
        .toMatchObject({ status: 'PAUSED' });
    } finally {
      releaseBody();
      await pause?.catch(() => undefined);
      await attempt?.catch(() => undefined);
      if (!writer.isReleased) await writer.release();
      transport.preparePinnedWebhook = originalPrepare;
    }
  });

  for (const mode of ['dispatch', 'replay']) {
    for (const outcome of ['success', 'http-error', 'disconnect']) {
      it(`${mode} ${outcome} cannot revert pause, URL, subscriptions or a rotated secret`, async () => {
        let response!: ServerResponse;
        let signalReceived!: () => void;
        const received = new Promise<void>((resolve) => { signalReceived = resolve; });
        let receivedBody = '';
        let receivedSignature = '';
        let receivedTimestamp = '';
        let receivedEvent = '';
        const server = createServer((req, res) => {
          req.setEncoding('utf8');
          req.on('data', (chunk) => { receivedBody += chunk; });
          req.on('end', () => {
            response = res;
            receivedSignature = String(req.headers['x-trovan-signature'] || '');
            receivedTimestamp = String(req.headers['x-trovan-timestamp'] || '');
            receivedEvent = String(req.headers['x-trovan-event'] || '');
            signalReceived();
          });
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const receiverUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/test-receiver`;
        const organizationId = randomUUID();
        await db.getRepository(Organization).save({ id: organizationId, name: 'Synthetic webhook tenant', slug: `webhook-${organizationId}` });
        const endpoint = await db.getRepository(Endpoint).save({
          organizationId, name: 'Synthetic webhook', url: receiverUrl,
          signingSecret: 'synthetic-old-secret', subscribedEvents: ['job.updated'], status: 'ACTIVE',
        });
        const delivery = await db.getRepository(Delivery).save({
          organizationId, endpointId: endpoint.id, eventType: 'job.updated',
          status: 'FAILED', attempts: 1, payload: { synthetic: true },
        });
        const pending = mode === 'dispatch'
          ? service().dispatchWebhookEvent({ organizationId, eventType: 'job.updated', payload: { synthetic: true } })
          : service().replayWebhookDelivery(organizationId, delivery.id);
        const fresh = new DataSource({ type: 'postgres', url, schema, entities });
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([received, new Promise<never>((_, reject) => {
            timeout = setTimeout(() => reject(new Error('Local receiver was not reached')), 3000);
          })]);
          clearTimeout(timeout);
          expect(receivedEvent).toBe('job.updated');
          expect(JSON.parse(receivedBody)).toMatchObject({ type: 'job.updated', data: { synthetic: true } });
          expect(receivedSignature).toBe(createHmac('sha256', 'synthetic-old-secret')
            .update(`${receivedTimestamp}.${receivedBody}`).digest('hex'));
          await fresh.initialize();
          const rotation = await service(fresh).rotateWebhookSigningSecret(endpoint.id, organizationId);
          await service(fresh).updateWebhookEndpoint(endpoint.id, organizationId, {
            status: 'PAUSED', url: `${receiverUrl}/changed`, subscribedEvents: ['route.completed'],
          });
          if (outcome === 'disconnect') response.destroy();
          else response.writeHead(outcome === 'success' ? 204 : 503).end();
          const result = await pending;
          if (mode === 'dispatch') expect(result).toMatchObject({ delivered: outcome === 'success' ? 1 : 0, failed: outcome === 'success' ? 0 : 1 });
          else expect(result.status).toBe(outcome === 'success' ? 'DELIVERED' : 'FAILED');
          const stored = await fresh.getRepository(Endpoint).findOneByOrFail({ id: endpoint.id });
          expect(stored).toMatchObject({
            status: 'PAUSED', url: `${receiverUrl}/changed`,
            subscribedEvents: ['route.completed'], signingSecret: rotation.signingSecret,
          });
          if (outcome === 'success') {
            expect(stored.lastDeliveryAt).toBeInstanceOf(Date);
            expect(stored.lastFailure).toBeNull();
          } else expect(stored.lastFailure).toBeTruthy();
        } finally {
          clearTimeout(timeout);
          response?.destroy();
          await pending.catch(() => undefined);
          if (fresh.isInitialized) await fresh.destroy();
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      });
    }
  }

  for (const mode of ['dispatch', 'replay']) {
    it(`${mode} cannot send after service suspension and preserves prior delivery history`, async () => {
      let requests = 0;
      const server = createServer((request, response) => {
        requests += 1;
        request.resume();
        response.writeHead(204).end();
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const organizationId = randomUUID();
      try {
        await db.getRepository(Organization).save({ id: organizationId, name: 'Suspended webhook tenant', slug: `webhook-${organizationId}` });
        const endpoint = await db.getRepository(Endpoint).save({
          organizationId, name: 'Suspended webhook',
          url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/test-receiver`,
          signingSecret: 'synthetic-signing-secret', subscribedEvents: ['job.updated'], status: 'ACTIVE',
        });
        const original = await db.getRepository(Delivery).save({
          organizationId, endpointId: endpoint.id, eventType: 'job.updated',
          status: 'FAILED', attempts: 1, payload: { synthetic: true },
          failureReason: 'Previous provider failure',
        });
        await db.getRepository(ServiceAccess).save({ organizationId, status: 'suspended', version: 1,
          reason: 'Synthetic suspension before webhook', changedAt: new Date() });
        const pending = mode === 'dispatch'
          ? service().dispatchWebhookEvent({ organizationId, eventType: 'job.updated', payload: { synthetic: true } })
          : service().replayWebhookDelivery(organizationId, original.id);
        if (mode === 'dispatch') {
          await expect(pending).resolves.toMatchObject({ delivered: 0, failed: 0, skipped: 1 });
        } else {
          await expect(pending).rejects.toThrow('Customer service is unavailable');
        }
        expect(requests).toBe(0);
        const stored = await db.getRepository(Delivery).findOneByOrFail({ id: original.id });
        expect(stored).toMatchObject({ status: 'FAILED', attempts: 1, failureReason: 'Previous provider failure' });
        const all = await db.getRepository(Delivery).find({ where: { organizationId } });
        if (mode === 'dispatch') {
          expect(all).toHaveLength(2);
          expect(all.find((item: any) => item.id !== original.id)).toMatchObject({
            status: 'SKIPPED', attempts: 0, failureReason: 'Customer service is unavailable',
          });
        } else expect(all).toHaveLength(1);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  }

  it('waits for a concurrent suspension before deciding whether to send', async () => {
    let requests = 0;
    const server = createServer((request, response) => {
      requests += 1;
      request.resume();
      response.writeHead(204).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const organizationId = randomUUID();
    const lock = db.createQueryRunner();
    await lock.connect();
    let releaseStarted = false;
    try {
      await db.getRepository(Organization).save({ id: organizationId, name: 'Racing webhook tenant', slug: `webhook-${organizationId}` });
      await db.getRepository(Endpoint).save({
        organizationId, name: 'Racing webhook',
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/test-receiver`,
        signingSecret: 'synthetic-signing-secret', subscribedEvents: ['job.updated'], status: 'ACTIVE',
      });
      await lock.startTransaction();
      await lock.manager.getRepository(Organization).findOne({
        where: { id: organizationId }, lock: { mode: 'pessimistic_write' },
      });
      await lock.manager.getRepository(ServiceAccess).save({ organizationId, status: 'suspended', version: 1,
        reason: 'Synthetic concurrent suspension', changedAt: new Date() });

      const pending = service().dispatchWebhookEvent({
        organizationId, eventType: 'job.updated', payload: { synthetic: true },
      });
      releaseStarted = true;
      await new Promise<void>((resolve) => setTimeout(resolve, 75));
      expect(requests).toBe(0);
      await lock.commitTransaction();
      await expect(pending).resolves.toMatchObject({ delivered: 0, failed: 0, skipped: 1 });
      expect(requests).toBe(0);
      const deliveries = await db.getRepository(Delivery).find({ where: { organizationId } });
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]).toMatchObject({ status: 'SKIPPED', attempts: 0 });
    } finally {
      if (lock.isTransactionActive) await lock.rollbackTransaction();
      await lock.release();
      if (releaseStarted) server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('rejects a sixth endpoint even when registrations race', async () => {
    const organizationId = randomUUID();
    await db.getRepository(Organization).save({
      id: organizationId, name: 'Endpoint limit tenant', slug: `webhook-${organizationId}`,
    });
    const attempts = await Promise.allSettled(Array.from({ length: 6 }, (_, index) =>
      service().createWebhookEndpoint(organizationId, {
        name: `Endpoint ${index + 1}`, url: 'https://example.com/hook', subscribedEvents: ['job.updated'],
      }),
    ));
    expect(attempts.filter((item) => item.status === 'fulfilled')).toHaveLength(5);
    expect(attempts.filter((item) => item.status === 'rejected')).toHaveLength(1);
    expect(await db.getRepository(Endpoint).count({ where: { organizationId } })).toBe(5);
  });

  for (const mode of ['dispatch', 'replay']) {
    it(`${mode} leaves the shared three-connection pool available while receivers are slow`, async () => {
      const heldResponses: ServerResponse[] = [];
      const signals: Array<() => void> = [];
      const received = Array.from({ length: 3 }, () => new Promise<void>((resolve) => signals.push(resolve)));
      let closing = false;
      const server = createServer((request, response) => {
        request.resume();
        request.on('end', () => {
          if (closing) { response.writeHead(204).end(); return; }
          heldResponses.push(response);
          signals[heldResponses.length - 1]?.();
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const limited = new DataSource({ type: 'postgres', url, schema, entities,
        extra: { max: 3, connectionTimeoutMillis: 1500 } });
      await limited.initialize();
      const organizationId = randomUUID();
      const otherOrganizationId = randomUUID();
      let pending: Promise<unknown> | undefined;
      try {
        await db.getRepository(Organization).save([
          { id: organizationId, name: 'Slow webhook tenant', slug: `webhook-${organizationId}` },
          { id: otherOrganizationId, name: 'Other tenant', slug: `webhook-${otherOrganizationId}` },
        ]);
        const endpoints = await db.getRepository(Endpoint).save(Array.from({ length: 3 }, (_, index) => ({
          organizationId, name: `Slow ${index + 1}`,
          url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/receiver`,
          signingSecret: 'synthetic-signing-secret', subscribedEvents: ['job.updated'], status: 'ACTIVE',
        })));
        const deliveries = mode === 'replay'
          ? await db.getRepository(Delivery).save(endpoints.map((endpoint: any) => ({
            organizationId, endpointId: endpoint.id, eventType: 'job.updated',
            status: 'FAILED', attempts: 1, payload: { synthetic: true },
          }))) : [];
        pending = mode === 'dispatch'
          ? service(limited).dispatchWebhookEvent({ organizationId, eventType: 'job.updated', payload: { synthetic: true } })
          : service(limited).replayWebhookDelivery(organizationId, deliveries[0].id);
        await Promise.race([received[0], new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('First receiver request did not arrive')), 3000))]);
        if (mode === 'replay') {
          const queued = await Promise.all(deliveries.slice(1).map((delivery: any) =>
            service(limited).replayWebhookDelivery(organizationId, delivery.id)));
          expect(queued.map((item: any) => item.status)).toEqual(['PENDING', 'PENDING']);
        }
        const unrelatedRead = limited.getRepository(Organization).findOneByOrFail({ id: otherOrganizationId });
        const readWasResponsive = await Promise.race([
          unrelatedRead.then(() => true),
          new Promise<false>((resolve) => setTimeout(() => resolve(false), 750)),
        ]);
        expect(readWasResponsive).toBe(true);
        expect(heldResponses).toHaveLength(1);
        heldResponses[0].writeHead(204).end();
        await pending;
        const second = service(limited).drainPendingWebhookDeliveries();
        await received[1];
        heldResponses[1].writeHead(204).end();
        await second;
        const third = service(limited).drainPendingWebhookDeliveries();
        await received[2];
        heldResponses[2].writeHead(204).end();
        await third;
      } finally {
        closing = true;
        heldResponses.forEach((response) => { if (!response.writableEnded) response.writeHead(204).end(); });
        await pending?.catch(() => undefined);
        await limited.destroy();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  }

  it('lets suspension commit during a slow response, then starts no new send', async () => {
    let requests = 0;
    let heldResponse: ServerResponse | undefined;
    let signalReceived!: () => void;
    const received = new Promise<void>((resolve) => { signalReceived = resolve; });
    const server = createServer((request, response) => {
      requests += 1;
      request.resume();
      request.on('end', () => { heldResponse = response; signalReceived(); });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const organizationId = randomUUID();
    let pending: Promise<unknown> | undefined;
    try {
      await db.getRepository(Organization).save({
        id: organizationId, name: 'Suspension after send', slug: `webhook-${organizationId}`,
      });
      await db.getRepository(Endpoint).save({
        organizationId, name: 'Slow receiver',
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/receiver`,
        signingSecret: 'synthetic-signing-secret', subscribedEvents: ['job.updated'], status: 'ACTIVE',
      });
      pending = service().dispatchWebhookEvent({
        organizationId, eventType: 'job.updated', payload: { synthetic: true },
      });
      await received;
      const suspension = db.transaction(async (manager) => {
        await manager.getRepository(Organization).findOne({
          where: { id: organizationId }, lock: { mode: 'pessimistic_write' },
        });
        await manager.getRepository(ServiceAccess).save({
          organizationId, status: 'suspended', version: 1,
          reason: 'Synthetic suspension during response', changedAt: new Date(),
        });
      });
      expect(await Promise.race([
        suspension.then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 750)),
      ])).toBe(true);
      const queuedAfterSuspension = service().dispatchWebhookEvent({
        organizationId, eventType: 'job.updated', payload: { synthetic: true },
      });
      heldResponse?.writeHead(204).end();
      await pending;
      expect(await queuedAfterSuspension).toMatchObject({ delivered: 0, failed: 0, skipped: 1 });
      expect(requests).toBe(1);
    } finally {
      if (heldResponse && !heldResponse.writableEnded) heldResponse.writeHead(204).end();
      await pending?.catch(() => undefined);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('admits at most two receiver attempts across organizations', async () => {
    const heldResponses: ServerResponse[] = [];
    const signals: Array<() => void> = [];
    const received = Array.from({ length: 3 }, () => new Promise<void>((resolve) => signals.push(resolve)));
    let closing = false;
    const server = createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        if (closing) { response.writeHead(204).end(); return; }
        heldResponses.push(response);
        signals[heldResponses.length - 1]?.();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    let pending: Promise<unknown> | undefined;
    try {
      const organizationIds = Array.from({ length: 3 }, () => randomUUID());
      await db.getRepository(Organization).save(organizationIds.map((id, index) => ({
        id, name: `Concurrent tenant ${index + 1}`, slug: `webhook-${id}`,
      })));
      await db.getRepository(Endpoint).save(organizationIds.map((organizationId, index) => ({
        organizationId, name: `Concurrent receiver ${index + 1}`,
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/receiver`,
        signingSecret: 'synthetic-signing-secret', subscribedEvents: ['job.updated'], status: 'ACTIVE',
      })));
      const attempts = organizationIds.slice(0, 2).map((organizationId) =>
        service().dispatchWebhookEvent({ organizationId, eventType: 'job.updated', payload: { synthetic: true } }));
      await received[1];
      const queued = await service().dispatchWebhookEvent({ organizationId: organizationIds[2],
        eventType: 'job.updated', payload: { synthetic: true } });
      expect(queued.queued).toBe(1);
      pending = Promise.all(attempts);
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      expect(heldResponses).toHaveLength(2);
      heldResponses[0].writeHead(204).end();
      await Promise.race(attempts);
      const recovered = service().drainPendingWebhookDeliveries();
      await received[2];
      heldResponses[1].writeHead(204).end();
      heldResponses[2].writeHead(204).end();
      await Promise.all([pending, recovered]);
    } finally {
      closing = true;
      heldResponses.forEach((response) => { if (!response.writableEnded) response.writeHead(204).end(); });
      await pending?.catch(() => undefined);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('recovers a persisted pending delivery after a new worker starts', async () => {
    let requests = 0;
    const server = createServer((request, response) => {
      requests += 1;
      request.resume();
      response.writeHead(204).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const organizationId = randomUUID();
    try {
      await db.getRepository(Organization).save({ id: organizationId, name: 'Recovered webhook tenant', slug: `webhook-${organizationId}` });
      const endpoint = await db.getRepository(Endpoint).save({
        organizationId, name: 'Recovered receiver',
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/receiver`,
        signingSecret: 'synthetic-signing-secret', subscribedEvents: ['job.updated'], status: 'ACTIVE',
      });
      const pending = await db.getRepository(Delivery).save({
        organizationId, endpointId: endpoint.id, eventType: 'job.updated',
        status: 'PENDING', attempts: 0, payload: { synthetic: true },
      });
      await service().drainPendingWebhookDeliveries();
      const stored = await db.getRepository(Delivery).findOneByOrFail({ id: pending.id });
      expect(stored.status).toBe('DELIVERED');
      expect(stored.attempts).toBe(1);
      expect(requests).toBe(1);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('queues a busy tenant without parking the caller, then drains from a new service instance', async () => {
    let requests = 0;
    let firstResponse: ServerResponse | undefined;
    let firstReceived!: () => void;
    const received = new Promise<void>((resolve) => { firstReceived = resolve; });
    const server = createServer((request, response) => {
      requests += 1;
      request.resume();
      request.on('end', () => {
        if (requests === 1) { firstResponse = response; firstReceived(); }
        else response.writeHead(204).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const organizationId = randomUUID();
    let first: Promise<unknown> | undefined;
    try {
      await db.getRepository(Organization).save({ id: organizationId, name: 'Queued webhook tenant', slug: `webhook-${organizationId}` });
      await db.getRepository(Endpoint).save({
        organizationId, name: 'Queued receiver',
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/receiver`,
        signingSecret: 'synthetic-signing-secret', subscribedEvents: ['job.updated'], status: 'ACTIVE',
      });
      first = service().dispatchWebhookEvent({ organizationId, eventType: 'job.updated', payload: { first: true } });
      await received;
      const second = service().dispatchWebhookEvent({ organizationId, eventType: 'job.updated', payload: { second: true } });
      const quick = await Promise.race([
        second.then((result: unknown) => result),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 750)),
      ]);
      expect(quick).toMatchObject({ queued: 1, delivered: 0 });
      expect(requests).toBe(1);
      firstResponse?.writeHead(204).end();
      await first;
      expect(await service().drainPendingWebhookDeliveries()).toBe(1);
      const rows = await db.getRepository(Delivery).find({ where: { organizationId } });
      expect(rows.map((row: any) => row.status)).toEqual(['DELIVERED', 'DELIVERED']);
      expect(requests).toBe(2);
    } finally {
      if (firstResponse && !firstResponse.writableEnded) firstResponse.writeHead(204).end();
      await first?.catch(() => undefined);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('never revives a queued notification after suspension and reactivation', async () => {
    let requests = 0;
    const server = createServer((request, response) => {
      requests += 1;
      request.resume();
      response.writeHead(204).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const organizationId = randomUUID();
    try {
      await db.getRepository(Organization).save({ id: organizationId, name: 'Reactivated webhook tenant', slug: `webhook-${organizationId}` });
      const endpoint = await db.getRepository(Endpoint).save({
        organizationId, name: 'Reactivated receiver',
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/receiver`,
        signingSecret: 'synthetic-signing-secret', subscribedEvents: ['job.updated'], status: 'ACTIVE',
      });
      const pending = await db.getRepository(Delivery).save({
        organizationId, endpointId: endpoint.id, eventType: 'job.updated',
        status: 'PENDING', attempts: 0, serviceAccessVersion: 0, payload: { synthetic: true },
      });
      await db.getRepository(ServiceAccess).save({ organizationId, status: 'active', version: 2,
        reason: 'Synthetic suspension and reactivation', changedAt: new Date() });
      await service().drainPendingWebhookDeliveries();
      expect(await db.getRepository(Delivery).findOneByOrFail({ id: pending.id }))
        .toMatchObject({ status: 'SKIPPED', attempts: 0 });
      expect(await service().drainPendingWebhookDeliveries()).toBe(0);
      expect(requests).toBe(0);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('claims one leased row once and recovers it only after lease expiry', async () => {
    let requests = 0;
    const server = createServer((request, response) => {
      requests += 1;
      request.resume();
      response.writeHead(204).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const organizationId = randomUUID();
    const secondConnection = new DataSource({ type: 'postgres', url, schema, entities });
    try {
      await secondConnection.initialize();
      await db.getRepository(Organization).save({ id: organizationId, name: 'Leased webhook tenant', slug: `webhook-${organizationId}` });
      const endpoint = await db.getRepository(Endpoint).save({
        organizationId, name: 'Leased receiver',
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/receiver`,
        signingSecret: 'synthetic-signing-secret', subscribedEvents: ['job.updated'], status: 'ACTIVE',
      });
      const pending = await db.getRepository(Delivery).save({
        organizationId, endpointId: endpoint.id, eventType: 'job.updated',
        status: 'PENDING', attempts: 0, payload: { synthetic: true },
      });
      const [one, two] = await Promise.all([
        (service() as any).claimWebhookDelivery(organizationId, pending.id),
        (service(secondConnection) as any).claimWebhookDelivery(organizationId, pending.id),
      ]);
      expect([one, two].filter(Boolean)).toHaveLength(1);
      expect(await service().drainPendingWebhookDeliveries()).toBe(0);
      expect(requests).toBe(0);
      await db.getRepository(Delivery).update({ id: pending.id }, { leaseExpiresAt: new Date(Date.now() - 1000) });
      expect(await service().drainPendingWebhookDeliveries()).toBe(1);
      expect(await db.getRepository(Delivery).findOneByOrFail({ id: pending.id }))
        .toMatchObject({ status: 'DELIVERED', attempts: 2, leaseToken: null });
      expect(requests).toBe(1);
    } finally {
      if (secondConnection.isInitialized) await secondConnection.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('rejects a full tenant outbox instead of accumulating unbounded waiting work', async () => {
    const organizationId = randomUUID();
    await db.getRepository(Organization).save({ id: organizationId, name: 'Full webhook tenant', slug: `webhook-${organizationId}` });
    const endpoint = await db.getRepository(Endpoint).save({
      organizationId, name: 'Full receiver', url: 'https://example.com/receiver',
      signingSecret: 'synthetic-signing-secret', subscribedEvents: ['job.updated'], status: 'ACTIVE',
    });
    const repo = db.getRepository(Delivery);
    try {
      await repo.save(Array.from({ length: 500 }, () => repo.create({
        organizationId, endpointId: endpoint.id, eventType: 'job.updated',
        status: 'PENDING', attempts: 0, payload: { synthetic: true },
      })));
      await expect(service().dispatchWebhookEvent({
        organizationId, eventType: 'job.updated', payload: { synthetic: true },
      })).rejects.toThrow('Webhook backlog is full');
      expect(await repo.count({ where: { organizationId, status: 'PENDING' } })).toBe(500);
    } finally {
      await repo.delete({ organizationId });
    }
  });

  it('automatically drains pending rows when the real platform scheduler is enabled', async () => {
    let requests = 0;
    const server = createServer((request, response) => {
      requests += 1;
      request.resume();
      response.writeHead(204).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const organizationId = randomUUID();
    const previousScheduler = process.env.ENABLE_SCHEDULER;
    let moduleRef: Awaited<ReturnType<ReturnType<typeof Test.createTestingModule>['compile']>> | undefined;
    try {
      await db.getRepository(Organization).save({ id: organizationId, name: 'Scheduled webhook tenant', slug: `webhook-${organizationId}` });
      const endpoint = await db.getRepository(Endpoint).save({
        organizationId, name: 'Scheduled receiver',
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/receiver`,
        signingSecret: 'synthetic-signing-secret', subscribedEvents: ['job.updated'], status: 'ACTIVE',
      });
      const pending = await db.getRepository(Delivery).save({
        organizationId, endpointId: endpoint.id, eventType: 'job.updated',
        status: 'PENDING', attempts: 0, payload: { synthetic: true },
      });
      process.env.ENABLE_SCHEDULER = '1';
      moduleRef = await Test.createTestingModule({ imports: [
        ConfigModule.forRoot({ ignoreEnvFile: true, isGlobal: true }),
        TypeOrmModule.forRoot({ type: 'postgres', url, schema, entities, synchronize: false, retryAttempts: 0 }),
        compiled('modules/platform/platform.module.js').PlatformModule,
      ] }).compile();
      await moduleRef.init();
      const deadline = Date.now() + 3500;
      let status = 'PENDING';
      while (Date.now() < deadline && status === 'PENDING') {
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
        status = (await db.getRepository(Delivery).findOneByOrFail({ id: pending.id })).status;
      }
      expect(status).toBe('DELIVERED');
      expect(requests).toBe(1);
    } finally {
      if (moduleRef) await moduleRef.close();
      if (previousScheduler === undefined) delete process.env.ENABLE_SCHEDULER;
      else process.env.ENABLE_SCHEDULER = previousScheduler;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('backfills only legacy pending events from the current active service epoch', async () => {
    const organizationId = randomUUID();
    await db.getRepository(Organization).save({ id: organizationId, name: 'Legacy webhook tenant', slug: `webhook-${organizationId}` });
    const endpoint = await db.getRepository(Endpoint).save({
      organizationId, name: 'Legacy receiver', url: 'https://example.com/receiver',
      signingSecret: 'synthetic-signing-secret', subscribedEvents: ['job.updated'], status: 'ACTIVE',
    });
    const changedAt = new Date(Date.now() - 60_000);
    await db.getRepository(ServiceAccess).save({ organizationId, status: 'active', version: 2,
      reason: 'Synthetic reactivation before eligible event', changedAt });
    const repo = db.getRepository(Delivery);
    const [old, current] = await repo.save([
      repo.create({ organizationId, endpointId: endpoint.id, eventType: 'job.updated',
        status: 'PENDING', attempts: 0, payload: {}, createdAt: new Date(changedAt.getTime() - 1000) }),
      repo.create({ organizationId, endpointId: endpoint.id, eventType: 'job.updated',
        status: 'PENDING', attempts: 0, payload: {} }),
    ]);
    const runner = db.createQueryRunner();
    await runner.connect();
    try {
      await runner.query('SET search_path TO trovan6_webhook_configuration, public');
      const Migration = compiled('database/migrations/1790042000000-DurableWebhookDeliveryClaims.js')
        .DurableWebhookDeliveryClaims1790042000000;
      await new Migration().up(runner);
      expect((await repo.findOneByOrFail({ id: old.id })).serviceAccessVersion).toBe(0);
      expect((await repo.findOneByOrFail({ id: current.id })).serviceAccessVersion).toBe(2);
    } finally {
      await runner.query('RESET search_path');
      await runner.release();
      await repo.delete({ organizationId });
    }
  });

  it('reports the fresh terminal result when another worker wins the enqueue race', async () => {
    let requests = 0;
    const server = createServer((request, response) => {
      requests += 1;
      request.resume();
      response.writeHead(204).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const organizationId = randomUUID();
    try {
      await db.getRepository(Organization).save({ id: organizationId, name: 'Worker-race webhook tenant', slug: `webhook-${organizationId}` });
      await db.getRepository(Endpoint).save({
        organizationId, name: 'Worker-race receiver',
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/receiver`,
        signingSecret: 'synthetic-signing-secret', subscribedEvents: ['job.updated'], status: 'ACTIVE',
      });
      const sender = service();
      (sender as any).processPendingWebhookDelivery = async () => {
        await service().drainPendingWebhookDeliveries();
        return null;
      };
      expect(await sender.dispatchWebhookEvent({
        organizationId, eventType: 'job.updated', payload: { synthetic: true },
      })).toMatchObject({ delivered: 1, queued: 0 });
      expect(requests).toBe(1);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
