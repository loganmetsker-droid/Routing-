import { describe, expect, it } from 'vitest';
import { createTrovanTheme } from './trovanTheme';
import { createOperationalTheme } from './operationalTheme';

describe('operational presentation boundary', () => {
  for (const mode of ['light', 'dark'] as const) {
    it(`preserves the public ${mode} theme while extending app styles`, () => {
      const parent = createTrovanTheme(mode);
      const before = JSON.stringify(parent);
      const operational = createOperationalTheme(parent);
      expect(JSON.stringify(parent)).toBe(before);
      expect(parent.typography.subtitle2.textTransform).toBe('uppercase');
      expect(parent.components?.MuiChip?.styleOverrides?.root).toMatchObject({ borderRadius: 6, textTransform: 'uppercase' });
      expect(operational.typography.subtitle2.textTransform).toBe('none');
      expect(operational.components?.MuiChip?.styleOverrides?.root).toMatchObject({
        borderRadius: 999, textTransform: 'none', maxWidth: '100%', height: 24,
      });
      expect(operational.components?.MuiChip?.styleOverrides?.filledPrimary)
        .toEqual(parent.components?.MuiChip?.styleOverrides?.filledPrimary);
      expect(operational.palette).toEqual(parent.palette);
    });
  }
});
