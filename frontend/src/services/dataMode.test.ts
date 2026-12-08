import { describe, expect, it } from 'vitest';
import { resolveTrovanDataMode, usesPreviewDataMode } from './dataMode';

describe('resolveTrovanDataMode', () => {
  it('keeps localhost on live data unless preview is explicitly requested', () => {
    const mode = resolveTrovanDataMode({
      env: {
        DEV: true,
        VITE_AUTH_BYPASS: 'true',
        VITE_MOCK_PREVIEW: 'false',
      },
      location: new URL('http://127.0.0.1:5194/dashboard'),
      hasPreviewBootstrap: false,
    });

    expect(mode).toBe('live');
    expect(usesPreviewDataMode(mode)).toBe(false);
  });

  it('supports explicit preview and simulated modes', () => {
    expect(
      resolveTrovanDataMode({
        env: {},
        location: new URL('http://127.0.0.1:5194/dashboard?workspaceMode=preview'),
      }),
    ).toBe('preview');

    const simulated = resolveTrovanDataMode({
      env: {},
      location: new URL('http://127.0.0.1:5194/dashboard?dataMode=simulated'),
    });

    expect(simulated).toBe('simulated');
    expect(usesPreviewDataMode(simulated)).toBe(true);
  });

  it('keeps the injected and environment preview paths available on loopback', () => {
    expect(
      resolveTrovanDataMode({
        env: { DEV: false },
        location: new URL('http://localhost:5186/dashboard'),
        hasPreviewBootstrap: true,
      }),
    ).toBe('preview');
    expect(
      resolveTrovanDataMode({
        env: { DEV: true, VITE_MOCK_PREVIEW: 'true' },
        location: new URL('http://[::1]:5186/dashboard'),
        hasPreviewBootstrap: false,
      }),
    ).toBe('preview');
  });

  it.each([
    'https://trytrovan.com/dashboard?workspaceMode=preview',
    'https://trytrovan.com/dashboard?dataMode=simulated',
    'https://trytrovan.com/dashboard?dataMode=degraded',
  ])('does not let a production link select non-live data: %s', (url) => {
    const mode = resolveTrovanDataMode({
      env: { DEV: false },
      location: new URL(url),
      hasPreviewBootstrap: false,
    });

    expect(mode).toBe('live');
    expect(usesPreviewDataMode(mode)).toBe(false);
  });

  it('ignores preview bootstrap and build-time preview flags on a production origin', () => {
    expect(
      resolveTrovanDataMode({
        env: {
          DEV: false,
          VITE_TROVAN_DATA_MODE: 'simulated',
          VITE_MOCK_PREVIEW: 'true',
        },
        location: new URL('https://trytrovan.com/dashboard'),
        hasPreviewBootstrap: true,
      }),
    ).toBe('live');
  });

  it('maps production workspace and legacy live auth overrides to live mode', () => {
    expect(
      resolveTrovanDataMode({
        env: { VITE_MOCK_PREVIEW: 'true' },
        location: new URL('http://trovan.localhost:5194/dashboard?workspaceMode=production'),
      }),
    ).toBe('live');

    expect(
      resolveTrovanDataMode({
        env: { VITE_MOCK_PREVIEW: 'true' },
        location: new URL('http://127.0.0.1:5194/dashboard?auth=live'),
      }),
    ).toBe('live');
  });
});
