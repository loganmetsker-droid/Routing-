import { Box, Chip, Stack, Typography } from '@mui/material';

type RouteStopStatusSummaryProps = {
  mode: 'customer' | 'staff-support';
  sequence: number;
  jobLabel: string;
  status: string;
  planned?: string | null;
  arrived?: string | null;
  departed?: string | null;
  proofRequired?: boolean;
};

// Presentation only: no identity, I/O, stop actions or sensitive evidence.
export default function RouteStopStatusSummary({
  mode, sequence, jobLabel, status, planned, arrived, departed, proofRequired,
}: RouteStopStatusSummaryProps) {
  const support = mode === 'staff-support';
  const normalized = status.toLowerCase().replace(/_/g, ' ');
  const tone = normalized === 'serviced' ? 'success'
    : normalized === 'failed' ? 'error'
      : normalized === 'rescheduled' || normalized === 'skipped' ? 'warning'
        : normalized === 'arrived' ? 'info' : 'default';
  const label = support ? normalized : status;
  return <Stack spacing={support ? 0.5 : 1.25}>
    <Stack direction="row" justifyContent="space-between" alignItems={support ? 'start' : 'center'} gap={1}>
      <Box sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
        <Typography variant={support ? 'body1' : 'h6'} fontWeight={support ? 600 : undefined}>
          Stop {sequence}{support ? ` · ${jobLabel}` : ''}
        </Typography>
        {!support && <Typography variant="body2" color="text.secondary">{jobLabel}</Typography>}
      </Box>
      <Chip label={label} color={tone} size={support ? 'small' : 'medium'} />
    </Stack>
    <Typography variant="body2" color="text.secondary">
      Planned: {planned || '—'} · Arrived: {arrived || '—'} · Departed: {departed || '—'}
    </Typography>
    {support && proofRequired && <Typography variant="caption" color="text.secondary">Proof required</Typography>}
  </Stack>;
}
