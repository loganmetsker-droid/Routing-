import { afterEach, describe, expect, it, vi } from 'vitest';

type SocketOptions = { auth: (send: (auth: { token?: string }) => void) => void };
const mocks = vi.hoisted(() => ({
  connect: vi.fn((_url: string, _options: SocketOptions) => ({ on: vi.fn(), disconnect: vi.fn() })),
  token: vi.fn<() => string | null>(() => 'synthetic-token'),
}));
vi.mock('socket.io-client', () => ({ io: mocks.connect }));
vi.mock('./apiClient', () => ({ getAuthToken: mocks.token }));

describe('realtime browser transport', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    mocks.token.mockReturnValue('synthetic-token');
    vi.resetModules();
  });

  it.each([
    ['protected staging', 'true', 'https://api.stage.example.test', true, true],
    ['normal production', 'false', 'https://api.example.test', false, true],
    ['local preview', 'false', 'http://localhost:3000', false, false],
  ] as const)('%s preserves the app bearer and only opts staging into edge cookies',
    async (_label, accessCookieFlag, backend, withCredentials, autoConnect) => {
      vi.stubEnv('VITE_WS_URL', backend);
      vi.stubEnv('VITE_WS_WITH_CREDENTIALS', accessCookieFlag);
      vi.stubEnv('VITE_ENABLE_SOCKETS', 'true');
      if (!autoConnect) vi.stubGlobal('window', {
        location: new URL('http://localhost:5000/?dataMode=preview'),
        __TROVAN_LOCAL_DEMO_PREVIEW__: true,
      });
      const socket = await import('./socket');
      socket.getDispatchSocket();
      socket.getTrackingSocket();
      expect(mocks.connect).toHaveBeenCalledTimes(2);
      for (const namespace of ['dispatch', 'tracking']) {
        expect(mocks.connect).toHaveBeenCalledWith(backend + '/' + namespace, expect.objectContaining({
          auth: expect.any(Function),
          withCredentials,
          autoConnect,
        }));
      }
      for (const [, options] of mocks.connect.mock.calls) {
        const send = vi.fn();
        mocks.token.mockReturnValue('synthetic-token');
        options.auth(send);
        expect(send).toHaveBeenLastCalledWith({ token: 'Bearer synthetic-token' });
        mocks.token.mockReturnValue('fresh-token');
        options.auth(send);
        expect(send).toHaveBeenLastCalledWith({ token: 'Bearer fresh-token' });
        mocks.token.mockReturnValue(null);
        options.auth(send);
        expect(send).toHaveBeenLastCalledWith({});
      }
    });
});
