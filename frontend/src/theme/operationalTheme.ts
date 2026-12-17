import { alpha, createTheme, type Theme } from '@mui/material/styles';

/** Application identity. Marketing and safety/status colours are deliberately separate. */
export const fleetDesk = {
  rail: '#17282e',
  railSelected: '#21605d',
  ink: '#17282e',
  accent: '#09665e',
  accentHover: '#07534d',
  mint: '#7edbca',
  pale: '#d9f1ea',
  paper: '#fff',
  canvas: '#f3f6f6',
  night: '#111d22',
  nightPaper: '#1b2a30',
  rule: '#d4dfe0',
  nightRule: '#3c5056',
  font: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
} as const;

/** Scope operator typography to the app, including its portaled menus/dialogs. */
export function createOperationalTheme(parent: Theme) {
  const dark = parent.palette.mode === 'dark';
  const accent = dark ? fleetDesk.mint : fleetDesk.accent;
  const focus = { outline: `2px solid ${accent}`, outlineOffset: 2, boxShadow: 'none' };
  const divider = dark ? fleetDesk.nightRule : fleetDesk.rule;
  const paper = dark ? fleetDesk.nightPaper : fleetDesk.paper;
  const ink = dark ? '#eaf5f4' : fleetDesk.ink;
  const muted = dark ? '#b6c9ca' : '#50646a';
  return createTheme(parent, {
    palette: {
      primary: { main: accent, dark: fleetDesk.accentHover, light: fleetDesk.mint, contrastText: dark ? fleetDesk.ink : '#fff' },
      background: { default: dark ? fleetDesk.night : fleetDesk.canvas, paper },
      text: { primary: ink, secondary: muted }, divider,
    },
    typography: {
      fontFamily: fleetDesk.font,
      ...Object.fromEntries(Object.keys(parent.typography).filter(
        (key) => /^(h[1-6]|body[12]|subtitle[12]|button|caption|overline)$/.test(key),
      ).map((key) => [key, { fontFamily: fleetDesk.font }])),
      subtitle2: { fontFamily: fleetDesk.font, fontWeight: 600, textTransform: 'none', letterSpacing: 0 },
    },
    components: {
      MuiPaper: { styleOverrides: { root: { backgroundColor: paper, borderColor: divider, boxShadow: 'none' } } },
      MuiCard: { styleOverrides: { root: { borderColor: divider, boxShadow: 'none' } } },
      MuiButton: { styleOverrides: {
        root: { fontWeight: 600, '&:focus-visible': focus },
        containedPrimary: {
          background: dark ? fleetDesk.mint : fleetDesk.accent, color: dark ? fleetDesk.ink : '#fff', boxShadow: 'none',
          '&:hover': { background: dark ? '#a6eadc' : fleetDesk.accentHover, boxShadow: 'none', transform: 'none' },
        },
        outlined: { borderColor: divider, color: ink, '&:hover': { borderColor: accent, backgroundColor: alpha(accent, 0.06) } },
        text: { color: accent, '&:hover': { backgroundColor: alpha(accent, 0.08) } },
      } },
      MuiIconButton: { styleOverrides: { root: { '&:focus-visible': focus } } },
      MuiOutlinedInput: { styleOverrides: { root: { '&.Mui-focused': { boxShadow: `0 0 0 2px ${alpha(accent, .28)}` } } } },
      MuiTabs: { styleOverrides: { indicator: { backgroundColor: accent } } },
      MuiTableCell: { styleOverrides: {
        head: { backgroundColor: dark ? fleetDesk.night : '#f2f6f6', color: muted, borderColor: divider, boxShadow: 'none' },
        body: { borderColor: divider },
      } },
      MuiChip: {
        styleOverrides: {
          filledPrimary: { backgroundColor: dark ? '#21403f' : fleetDesk.pale, color: accent },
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
