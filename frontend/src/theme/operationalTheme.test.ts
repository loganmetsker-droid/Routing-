import { describe, expect, it } from 'vitest';
import { getContrastRatio } from '@mui/material/styles';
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
      expect(parent.palette.primary.main).toBe('#B87333');
      expect(operational.palette.primary.main).toBe(mode === 'dark' ? '#7edbca' : '#09665e');
      expect(operational.typography.body2.fontFamily).toMatch(/^system-ui/);
      expect(getContrastRatio(operational.palette.primary.main, operational.palette.primary.contrastText)).toBeGreaterThanOrEqual(4.5);
      expect(getContrastRatio(operational.palette.text.secondary, operational.palette.background.paper)).toBeGreaterThanOrEqual(4.5);
      for (const signal of ['success', 'warning', 'error', 'info'] as const) expect(operational.palette[signal]).toEqual(parent.palette[signal]);
    });
  }
});
