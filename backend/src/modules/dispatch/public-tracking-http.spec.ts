import { Test } from '@nestjs/testing';
import { createRequire } from 'module';
import { join } from 'path';
import request from 'supertest';

describe('public tracking HTTP contract', () => {
  it('serves status-only results without caching and restricts revoke to operators', async () => {
    const require = createRequire(join(process.cwd(), 'package.json'));
    const { RouteRunsController } = require(join(process.cwd(), 'dist/backend/src/modules/dispatch/route-runs.controller.js'));
    const { RouteRunsService } = require(join(process.cwd(), 'dist/backend/src/modules/dispatch/route-runs.service.js'));
    const summary = { ok: true, locationSharing: { state: 'summary', reason: 'completed' }, latestTelemetry: null, vehicle: null, stops: [] };
    const module = await Test.createTestingModule({
      controllers: [RouteRunsController],
      providers: [{ provide: RouteRunsService, useValue: { getPublicTracking: vi.fn().mockResolvedValue(summary) } }],
    }).compile();
    const app = module.createNestApplication(); app.setGlobalPrefix('api'); await app.init();
    try {
      const result = await request(app.getHttpServer()).get('/api/public/tracking/synthetic').expect(200);
      expect(result.body).toEqual(summary);
      expect(result.headers['cache-control']).toBe('no-store, private');
      expect(result.headers['referrer-policy']).toBe('no-referrer');
      expect(Reflect.getMetadata('roles', RouteRunsController.prototype.revokeShareLinks)).toEqual(['OWNER', 'ADMIN', 'DISPATCHER']);
      expect(Reflect.getMetadata('isPublic', RouteRunsController.prototype.revokeShareLinks)).not.toBe(true);
    } finally { await app.close(); }
  });
});
