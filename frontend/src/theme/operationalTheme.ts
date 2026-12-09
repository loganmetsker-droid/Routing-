import { createTheme, type Theme } from '@mui/material/styles';

/** Scope operator typography to the app, including its portaled menus/dialogs. */
export function createOperationalTheme(parent: Theme) {
  return createTheme(parent, {
    typography: {
      subtitle2: { fontWeight: 650, textTransform: 'none', letterSpacing: 0 },
    },
    components: {
      MuiChip: {
        styleOverrides: {
          root: {
            borderRadius: 999,
            fontWeight: 650,
            fontSize: '0.7rem',
            letterSpacing: 0,
            textTransform: 'none',
          },
          sizeSmall: { fontSize: '0.68rem' },
        },
      },
    },
  });
}
