import { Box, Button, Stack, Typography } from '@mui/material';

export const staffWorkspaceViews = [
  { key: 'overview', label: 'Overview', help: 'Recent activity at a glance' },
  { key: 'jobs', label: 'Jobs', help: 'Review jobs and correct an unstarted job label' },
  { key: 'customers', label: 'Customers', help: 'Review names and contact details' },
  { key: 'routes', label: 'Routing & Dispatch', help: 'Review stops and initial driver assignment' },
  { key: 'exceptions', label: 'Exceptions', help: 'Review or acknowledge an open exception' },
  { key: 'drivers', label: 'Drivers', help: 'Read driver roster' },
  { key: 'vehicles', label: 'Vehicles', help: 'Read vehicle roster' },
  { key: 'activity', label: 'Session activity', help: 'Read sanitized audit activity' },
] as const;

export type StaffWorkspaceView = (typeof staffWorkspaceViews)[number]['key'];

export function StaffSupportWorkspaceNavigation({ current, pending, onSelect }: {
  current: StaffWorkspaceView;
  pending: boolean;
  onSelect: (view: StaffWorkspaceView) => void;
}) {
  return (
    <Stack component="nav" aria-label="Staff workspace areas" direction="row" flexWrap="wrap" gap={0.75} sx={{ py: 2, borderBottom: '1px solid #D9DED7' }}>
      {staffWorkspaceViews.map(({ key, label, help }) => (
        <Button key={key} variant={current === key ? 'contained' : 'outlined'}
          aria-current={current === key ? 'page' : undefined} aria-disabled={pending}
          title={help} onClick={() => { if (!pending) onSelect(key); }}
          sx={{
            minHeight: 44, textTransform: 'none', borderColor: '#9BB3A3',
            color: current === key ? '#fff' : '#286847',
            ...(current === key && { bgcolor: '#286847', '&:hover': { bgcolor: '#20583B' } }),
            '&[aria-disabled="true"]': { opacity: 0.65 },
          }}>{label}</Button>
      ))}
    </Stack>
  );
}

export function StaffSupportWorkspaceScope() {
  return (
    <Box component="section" aria-label="Allowed audited actions" sx={{ mb: 2, px: 2, py: 1.5, bgcolor: '#EDF5EF', borderLeft: '3px solid #286847' }}>
      <Typography component="h2" fontWeight={700}>Five audited actions</Typography>
      <Typography variant="body2" color="text.secondary">
        Correct a customer name, correct a customer contact, correct an unstarted job label,
        assign an initial route driver, or acknowledge an open exception. Every change requires confirmation.
      </Typography>
    </Box>
  );
}
