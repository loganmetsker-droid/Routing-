import { describe, expect, it } from 'vitest';
import { isConfirmedPublishedPlan, resolveRoutingWorkspaceMode } from './routingWorkspaceMode';

describe('resolveRoutingWorkspaceMode', () => {
  it.each([
    ['https://trytrovan.com/routing?workspaceMode=dev&capture=marketing', true],
    ['https://staff.trytrovan.com/routing?workspaceMode=test&scenario=clean-route-day', true],
    ['http://127.0.0.1:5231/routing?workspaceMode=dev&capture=marketing', false],
  ])('never enables local scenarios outside a loopback development build: %s', (url, dev) => {
    expect(resolveRoutingWorkspaceMode(new URL(url), dev)).toBe('production');
  });

  it('keeps intentional local scenarios available in development', () => {
    expect(resolveRoutingWorkspaceMode(new URL('http://localhost:5231/routing?workspaceMode=test'), true))
      .toBe('dev-test');
    expect(resolveRoutingWorkspaceMode(new URL('http://127.0.0.1:5231/routing'), true))
      .toBe('dev-test');
  });

  it('honors an explicit production mode on localhost', () => {
    expect(resolveRoutingWorkspaceMode(new URL('http://127.0.0.1:5231/routing?workspaceMode=production'), true))
      .toBe('production');
  });
});

describe('isConfirmedPublishedPlan', () => {
  it('requires the expected plan and a published server status', () => {
    expect(isConfirmedPublishedPlan({ id: 'plan-1', status: 'PUBLISHED' }, 'plan-1')).toBe(true);
    expect(isConfirmedPublishedPlan({ id: 'plan-1', status: 'draft' }, 'plan-1')).toBe(false);
    expect(isConfirmedPublishedPlan({ id: 'plan-2', status: 'PUBLISHED' }, 'plan-1')).toBe(false);
    expect(isConfirmedPublishedPlan(null, 'plan-1')).toBe(false);
  });
});
