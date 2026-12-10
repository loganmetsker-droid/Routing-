import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiFetch } from './api.session';
import { getMyOnboardingProgress, getOnboardingCatalog, getOnboardingTeamProgress } from './onboardingApi';

vi.mock('./api.session', () => ({ apiFetch: vi.fn() }));
vi.mock('./api.preview', () => ({ isPreview: () => false }));

describe('Academy HTTP collections', () => {
  beforeEach(() => { vi.mocked(apiFetch).mockReset(); });
  for (const [key, load, row] of [
    ['modules', getOnboardingCatalog, { key: 'route-operations' }],
    ['progress', getMyOnboardingProgress, { moduleKey: 'start-here', status: 'COMPLETED' }],
    ['members', getOnboardingTeamProgress, { userId: 'test-user', completedModuleKeys: ['start-here'] }],
  ] as const) {
    it(`reads ${key} from the actual HTTP envelope and the older named list`, async () => {
      for (const data of [{ items: [row], total: 1 }, { [key]: [row] }]) {
        vi.mocked(apiFetch).mockResolvedValueOnce(Response.json({ data }));
        expect(await load()).toEqual([row]);
      }
    });
    it(`does not turn missing ${key} into a valid empty collection`, async () => {
      vi.mocked(apiFetch).mockResolvedValueOnce(Response.json({ data: {} }));
      await expect(load()).rejects.toThrow('unreadable list');
      vi.mocked(apiFetch).mockResolvedValueOnce(Response.json({ data: { items: [], total: 0 } }));
      expect(await load()).toEqual([]);
    });
  }
});
