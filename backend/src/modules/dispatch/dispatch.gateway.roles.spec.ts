import { describe, expect, it, vi } from 'vitest';

vi.mock('../../common/websocket/socket-auth.util', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../common/websocket/socket-auth.util')>();
  return { ...actual, authenticateSocket: vi.fn() };
});

import { authenticateSocket } from '../../common/websocket/socket-auth.util';
import { DispatchGateway } from './dispatch.gateway';

describe('DispatchGateway fleet-read roles', () => {
  function fixture(roles: string[]) {
    const auth = { organizationId: 'org-1', roles, userId: 'user-1', sessionId: 'session-1', token: 'synthetic', expiresAt: Date.now() + 60_000 };
    vi.mocked(authenticateSocket).mockResolvedValue(auth);
    const gateway = new DispatchGateway({} as never, {} as never);
    const authority = {
      authenticateAndAttach: vi.fn(async (_client: unknown, authenticate: () => Promise<unknown>) => {
        await authenticate();
        return true;
      }),
      authorize: vi.fn(async () => auth), emit: vi.fn(), remove: vi.fn(),
    };
    (gateway as unknown as { authority: typeof authority }).authority = authority;
    const client = { id: 'socket-1', join: vi.fn(), emit: vi.fn(), disconnect: vi.fn() };
    return { gateway, client };
  }

  it('does not join a driver to tenant-wide dispatch rooms', async () => {
    const { gateway, client } = fixture(['DRIVER']);
    await gateway.handleConnection(client as never);
    expect(client.join).not.toHaveBeenCalled();
    expect((await gateway.handleSubscribeRoutes(client as never)).event).toBe('error');
    expect((await gateway.handleSubscribeVehicles(client as never)).event).toBe('error');
    expect(client.join).not.toHaveBeenCalled();
  });

  it('keeps a dispatcher subscribed to tenant-wide route events', async () => {
    const { gateway, client } = fixture(['DISPATCHER']);
    await gateway.handleConnection(client as never);
    expect(client.join).toHaveBeenCalledWith('dispatch:org:org-1');
    expect((await gateway.handleSubscribeRoutes(client as never)).event).toBe('subscribed');
  });
});
