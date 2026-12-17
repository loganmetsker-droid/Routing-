import { describe, expect, it, vi } from 'vitest';
import { runDispatchBatch } from './dispatchBatch';

describe('runDispatchBatch', () => {
  it('reports partial dispatch instead of claiming every route was sent', async () => {
    const dispatch = vi.fn(async (id: string) => id !== 'route-2');
    expect(await runDispatchBatch(['route-1', 'route-2', 'route-3'], dispatch)).toEqual({
      sentCount: 2,
      failedCount: 1,
    });
    expect(dispatch.mock.calls.map(([id]) => id)).toEqual(['route-1', 'route-2', 'route-3']);
  });

  it('counts a rejected route attempt as failed and continues the batch', async () => {
    const dispatch = vi.fn(async (id: string) => {
      if (id === 'route-1') throw new Error('backend refused route');
      return true;
    });
    expect(await runDispatchBatch(['route-1', 'route-2'], dispatch)).toEqual({ sentCount: 1, failedCount: 1 });
  });
});
