import { DataSource } from 'typeorm';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.TROVAN6_TEST_DATABASE_URL;

describe.skipIf(!url)('API key revocation with real PostgreSQL', () => {
  const require = createRequire(join(process.cwd(), 'package.json'));
  const compiled = (path: string) => require(join(process.cwd(), 'dist/backend/src', path));
  const schema = 'trovan6_api_key_lifetime';
  let db: DataSource;
  let ApiKey: any; let WebhookEndpoint: any; let WebhookDelivery: any; let PlatformService: any;
  let entities: any[];

  beforeAll(async () => {
    const target = new URL(url!);
    if (!['localhost', '127.0.0.1'].includes(target.hostname) ||
        !/^\/trovan6_audit_[a-z0-9_]+$/.test(target.pathname)) {
      throw new Error('Use an isolated local trovan6_audit_* database only');
    }
    ApiKey = compiled('modules/platform/entities/api-key.entity.js').ApiKey;
    WebhookEndpoint = compiled('modules/platform/entities/webhook-endpoint.entity.js').WebhookEndpoint;
    WebhookDelivery = compiled('modules/platform/entities/webhook-delivery.entity.js').WebhookDelivery;
    PlatformService = compiled('modules/platform/platform.service.js').PlatformService;
    const Access = compiled('modules/organizations/entities/organization-service-access.entity.js').OrganizationServiceAccess;
    entities = [ApiKey, WebhookEndpoint, WebhookDelivery, Access];
    db = new DataSource({ type: 'postgres', url, schema, entities });
    await db.initialize();
    await db.query('CREATE SCHEMA IF NOT EXISTS trovan6_api_key_lifetime');
    await db.synchronize();
  });
  afterAll(async () => { if (db?.isInitialized) await db.destroy(); });

  function service(connection = db, apiKeys = connection.getRepository(ApiKey)) {
    return new PlatformService(apiKeys, connection.getRepository(WebhookEndpoint),
      connection.getRepository(WebhookDelivery), { get: (_: string, fallback: unknown) => fallback });
  }

  it('cannot resurrect a key revoked after the authentication lookup', async () => {
    const created = await service().createApiKey(randomUUID(), { name: 'Synthetic race key', scopes: ['jobs:read'] });
    const repo = db.getRepository(ApiKey);
    let signalRead!: () => void;
    let resume!: () => void;
    const hasRead = new Promise<void>((resolve) => { signalRead = resolve; });
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const intercepted = new Proxy(repo, {
      get(target, property) {
        if (property === 'findOne') return async (options: any) => {
          const snapshot = await target.findOne(options);
          signalRead();
          await gate;
          return snapshot;
        };
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const attempt = service(db, intercepted).authenticateApiKey(created.secret);
    await hasRead;
    const fresh = new DataSource({ type: 'postgres', url, schema, entities });
    try {
      await fresh.initialize();
      await service(fresh).revokeApiKey(created.apiKey.id, created.apiKey.organizationId);
    } finally { resume(); }
    try {
      expect(await attempt).toBeNull();
      const persisted = await fresh.getRepository(ApiKey).findOneByOrFail({ id: created.apiKey.id });
      expect(persisted.revokedAt).toBeInstanceOf(Date);
      expect(persisted.lastUsedAt).toBeNull();
      expect(await service(fresh).authenticateApiKey(created.secret)).toBeNull();
    } finally { if (fresh.isInitialized) await fresh.destroy(); }
  });

  it('keeps sequential revocation durable and does not affect another key or tenant', async () => {
    const organizationId = randomUUID();
    const own = await service().createApiKey(organizationId, { name: 'Synthetic own key' });
    const other = await service().createApiKey(randomUUID(), { name: 'Synthetic other key' });
    expect(await service().authenticateApiKey(own.secret)).toMatchObject({ id: own.apiKey.id });
    await expect(service().revokeApiKey(own.apiKey.id, other.apiKey.organizationId)).rejects.toThrow('not found');
    await service().revokeApiKey(own.apiKey.id, organizationId);
    await service().revokeApiKey(own.apiKey.id, organizationId);
    expect(await service().authenticateApiKey(own.secret)).toBeNull();
    expect(await service().authenticateApiKey(other.secret)).toMatchObject({ id: other.apiKey.id });
    expect((await service().getOverview(organizationId)).apiKeysActive).toBe(0);
    expect((await service().getOverview(other.apiKey.organizationId)).apiKeysActive).toBe(1);
  });

  it('does not record usage for an incorrect secret or return stored key material', async () => {
    const created = await service().createApiKey(randomUUID(), { name: 'Synthetic secret test', scopes: ['jobs:read'] });
    expect(await service().authenticateApiKey(`${created.secret}wrong`)).toBeNull();
    expect((await db.getRepository(ApiKey).findOneByOrFail({ id: created.apiKey.id })).lastUsedAt).toBeNull();
    const authenticated = await service().authenticateApiKey(created.secret);
    expect(authenticated).toMatchObject({ id: created.apiKey.id, scopes: ['jobs:read'] });
    expect(authenticated.lastUsedAt).toBeTruthy();
    expect(authenticated.keyHash).toBeUndefined();
    expect(authenticated.secret).toBeUndefined();
    const listed = await service().listApiKeys(created.apiKey.organizationId);
    expect(JSON.stringify(listed)).not.toContain(created.secret);
    expect(JSON.stringify(listed)).not.toContain('keyHash');
  });
});
