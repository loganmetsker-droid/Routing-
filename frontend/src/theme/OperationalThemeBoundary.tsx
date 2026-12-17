import { useMemo, type ReactNode } from 'react';
import { ThemeProvider, useTheme } from '@mui/material/styles';
import { createOperationalTheme } from './operationalTheme';

export function OperationalThemeBoundary({ children }: { children: ReactNode }) {
  const parent = useTheme();
  const theme = useMemo(() => createOperationalTheme(parent), [parent]);
  return <ThemeProvider theme={theme}>{children}</ThemeProvider>;
}
