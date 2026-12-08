import { describe, expect, it } from 'vitest';
import { routeNeedsAttention, routesForPreview } from './operationsV2Data';

describe('operations v2 preview data', () => {
  it('keeps the attention filter truthful', () => {
    const routes = routesForPreview('ready', true);
    expect(routes).toHaveLength(3);
    expect(routes.every(routeNeedsAttention)).toBe(true);
  });

  it('uses a distinct dense state without changing route health', () => {
    const routes = routesForPreview('dense');
    expect(routes).toHaveLength(16);
    expect(routes.filter(routeNeedsAttention)).toHaveLength(6);
  });
});
