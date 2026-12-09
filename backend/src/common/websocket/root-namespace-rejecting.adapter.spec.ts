import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { WebSocketGateway } from '@nestjs/websockets';
import type { AddressInfo } from 'node:net';
import type { Socket as ServerSocket } from 'socket.io';
import { io, type Socket as ClientSocket } from 'socket.io-client';
import { RootNamespaceRejectingIoAdapter } from './root-namespace-rejecting.adapter';

function handleProbeConnection(client: ServerSocket) {
  if (client.handshake.auth?.token !== 'synthetic-allowed') {
    client.disconnect(true);
    return;
  }
  client.emit('probe:ready');
}

@WebSocketGateway({ namespace: '/tracking' })
class TrackingProbeGateway {
  handleConnection(client: ServerSocket) { handleProbeConnection(client); }
}

@WebSocketGateway({ namespace: '/dispatch' })
class DispatchProbeGateway {
  handleConnection(client: ServerSocket) { handleProbeConnection(client); }
}

describe('Socket.IO root namespace boundary', () => {
  let app: INestApplication;
  let base: string;
  const clients: ClientSocket[] = [];

  function connect(
    namespace = '',
    token?: string,
    transport: 'websocket' | 'polling' = 'websocket',
  ) {
    const client = io(`${base}${namespace}`, {
      transports: [transport],
      reconnection: false,
      forceNew: true,
      autoConnect: false,
      timeout: 2_000,
      auth: token ? { token } : {},
    });
    clients.push(client);
    return client;
  }

  function waitFor(
    client: ClientSocket,
    wanted: 'connect_error' | 'disconnect' | 'probe:ready',
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Socket ${wanted} timeout`));
      }, 2_000);
      const failure = wanted === 'connect_error' ? 'connect' : 'connect_error';
      const cleanup = () => {
        clearTimeout(timer);
        client.off(wanted, onSuccess);
        client.off(failure, onFailure);
      };
      const onSuccess = () => { cleanup(); resolve(); };
      const onFailure = () => { cleanup(); reject(new Error(`Unexpected socket ${failure}`)); };
      client.once(wanted, onSuccess);
      client.once(failure, onFailure);
    });
  }

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      providers: [TrackingProbeGateway, DispatchProbeGateway],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.useWebSocketAdapter(new RootNamespaceRejectingIoAdapter(app));
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    clients.forEach((client) => client.disconnect());
    if (app) await app.close();
  });

  it.each(['websocket', 'polling'] as const)(
    'refuses an anonymous root namespace connection over %s',
    async (transport) => {
      const root = connect('', undefined, transport);
      const refused = waitFor(root, 'connect_error');
      root.connect();
      await refused;
      expect(root.connected).toBe(false);
      await vi.waitFor(() => expect(root.io.engine.readyState).toBe('closed'));
    },
  );

  it.each(['/tracking', '/dispatch'])(
    'preserves authorized and denied %s gateway connections',
    async (namespace) => {
      const allowed = connect(namespace, 'synthetic-allowed');
      const ready = waitFor(allowed, 'probe:ready');
      allowed.connect();
      await ready;
      expect(allowed.connected).toBe(true);

      const denied = connect(namespace);
      const disconnected = waitFor(denied, 'disconnect');
      denied.connect();
      await disconnected;
      expect(denied.connected).toBe(false);
    },
  );
});
