import { useMemo, type ReactNode } from 'react';
import { createTheme, ThemeProvider, useTheme } from '@mui/material/styles';
import './workspace-polish.css';

const polishedSections = new Set(['customers', 'drivers', 'vehicles', 'analytics', 'tracking', 'pod', 'exceptions', 'settings', 'academy']);

/** Presentation-only boundary. Keeps public pages and approved daily-work screens untouched. */
export function WorkspacePolish({ pathname, children }: { pathname: string; children: ReactNode }) {
  const parent = useTheme();
  const section = pathname.split('/')[1];
  const theme = useMemo(() => createTheme(parent, {
    typography: {
      fontFamily: "'Instrument Sans', 'Avenir Next', 'Segoe UI', sans-serif",
      fontWeightRegular: 400, fontWeightMedium: 500, fontWeightBold: 600,
      body1: { fontSize: 14, lineHeight: 1.6 }, body2: { fontSize: 14, lineHeight: 1.5 },
      caption: { fontSize: 12, lineHeight: 1.5, letterSpacing: 0 },
      subtitle2: { fontSize: 14, fontWeight: 500, textTransform: 'none', letterSpacing: 0 },
      button: { fontSize: 14, fontWeight: 500, textTransform: 'none', letterSpacing: 0 },
      h1: { fontSize: 30, fontWeight: 600 }, h2: { fontSize: 26, fontWeight: 600 },
      h3: { fontSize: 24, fontWeight: 600 }, h4: { fontSize: 22, fontWeight: 600 },
      h5: { fontSize: 18, fontWeight: 600 }, h6: { fontSize: 16, fontWeight: 600 },
    },
    components: {
      MuiButton: { styleOverrides: { root: { borderRadius: 6, boxShadow: 'none', fontWeight: 500, textTransform: 'none' }, containedPrimary: { backgroundImage: 'none', backgroundColor: '#a96332', color: '#fff' } } },
      MuiInputBase: { styleOverrides: { root: { fontSize: 14 } } },
      MuiChip: { styleOverrides: {
        root: { fontSize: 12, fontWeight: 500, textTransform: 'none', letterSpacing: 0, borderRadius: 16 },
        filledSuccess: { backgroundColor: '#13743b', color: '#fff' },
        filledInfo: { backgroundColor: '#1768b3', color: '#fff' },
        outlinedSuccess: { color: parent.palette.mode === 'dark' ? '#75d99b' : '#13743b' },
        outlinedInfo: { color: parent.palette.mode === 'dark' ? '#8bc7ff' : '#1768b3' },
      } },
      MuiTableCell: { styleOverrides: { root: { fontSize: 14, lineHeight: 1.5, padding: '14px 16px' }, head: { fontSize: 12, fontWeight: 500, textTransform: 'none', letterSpacing: 0 } } },
      MuiDialog: { styleOverrides: { paper: { borderRadius: 12 } } },
    },
  }), [parent]);
  if (!polishedSections.has(section)) return children;
  return <ThemeProvider theme={theme}><div className="workspace-polish" data-section={section} data-color-mode={parent.palette.mode}>{children}</div></ThemeProvider>;
}
