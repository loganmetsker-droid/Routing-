import { JwtService } from '@nestjs/jwt';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { from } from 'rxjs';
import { Server } from 'socket.io';
import { describe, expect, it } from 'vitest';
import { runStagingSocketChecks } from '../../../../scripts/staging-socket-smoke.mjs';
import { DispatchGateway } from '../../modules/dispatch/dispatch.gateway';
import { TrackingGateway } from '../../modules/tracking/tracking.gateway';

describe('actual dispatch and tracking Socket.IO gateway contract', () => {
  it('applies both application grants and denials when subscriptions arrive during initial auth', async () => {
    const jwt = new JwtService({ secret: 'local-synthetic-socket-gateway-fixture' });
    const org = 'synthetic-org';
    const tokens = Object.fromEntries(['fleet', 'driver'].map(sub => [sub, jwt.sign(
      { sub, organizationId: org, sid: sub }, { expiresIn: 60 },
    )]));
    const initial = new Map<string, Promise<void>>();
    const repo = {
      async findOne({ where }) {
        if (!where.organizationId) await initial.get(where.userId);
        return { id: where.id, organizationId: org, revokedAt: null };
      },
      async update() { return { affected: 1 }; },
      manager: {
        getRepository(entity) {
          return {
            async findOne({ where }) {
              if (entity.name === 'AppUser') return { isActive: true };
              if (entity.name === 'OrganizationMembership') return { roles: [where.userId === 'driver' ? 'DRIVER' : 'DISPATCHER'] };
              return null;
            },
          };
        },
      },
    };
    const dispatch = new DispatchGateway(jwt, repo as never);
    const tracking = new TrackingGateway({ getLatestVehicleLocations: async () => [] } as never, jwt, repo as never);
    const http = createServer();
    const io = new Server(http);
    const adapter = new IoAdapter();
    for (const [namespace, event, gateway, subscribe] of [
      ['dispatch', 'subscribe:routes', dispatch, dispatch.handleSubscribeRoutes.bind(dispatch)],
      ['tracking', 'subscribe:locations', tracking, tracking.handleSubscribeLocations.bind(tracking)],
    ] as const) {
      io.of('/' + namespace).on('connection', client => {
        const entry = Object.entries(tokens).find(([, token]) => client.handshake.auth.token === token);
        if (entry) {
          // Hold the first DB session read until the client actually emits
          // its subscription, without fake timers or a fixed startup delay.
          initial.set(entry[0], new Promise<void>(resolve => client.once(event, resolve)));
        }
        void gateway.handleConnection(client);
        adapter.bindMessageHandlers(client, [{
          message: event,
          callback: () => subscribe(client),
        }], result => from(Promise.resolve(result)));
        client.once('disconnect', () => gateway.handleDisconnect(client));
      });
    }
    try {
      await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
      const results = await runStagingSocketChecks({
        backendUrl: 'http://127.0.0.1:' + (http.address() as AddressInfo).port,
        authToken: tokens.fleet,
        driverAuthToken: tokens.driver,
        env: {},
        deadlineMs: 2_000,
      });
      expect(results.map(({ status, event }) => [status, event])).toEqual([
        ['pass', 'subscribed'], ['pass', 'application-denial'], ['pass', 'application-denial'],
        ['pass', 'subscribed'], ['pass', 'application-denial'], ['pass', 'application-denial'],
      ]);
    } finally {
      dispatch.onModuleDestroy();
      tracking.onModuleDestroy();
      await io.close();
    }
  });
});
