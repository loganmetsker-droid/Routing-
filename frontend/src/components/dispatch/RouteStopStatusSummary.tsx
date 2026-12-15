import { Box, Chip, Stack, Typography } from '@mui/material';
import { CheckCircle } from '@mui/icons-material';
import { readableStatus } from '../../features/dispatch/utils/routeStopPresentation';

type RouteStopStatusSummaryProps = {
  mode: 'customer' | 'staff-support';
  sequence: number;
  jobLabel: string;
  status: string;
  planned?: string | null;
  arrived?: string | null;
  departed?: string | null;
  proofRequired?: boolean;
  stopCount?: number;
  proofLabel?: string;
  variance?: number;
  jobId?: string;
};

// Presentation only: no identity, I/O, stop actions or sensitive evidence.
export default function RouteStopStatusSummary({
  mode, sequence, jobLabel, status, planned, arrived, departed, proofRequired,
  stopCount, proofLabel, variance, jobId,
}: RouteStopStatusSummaryProps) {
  const support = mode === 'staff-support';
  const normalized = status.toLowerCase().replace(/_/g, ' ');
  const tone = normalized === 'serviced' ? 'success'
    : normalized === 'failed' ? 'error'
      : normalized === 'rescheduled' || normalized === 'skipped' ? 'warning'
        : normalized === 'arrived' ? 'info' : 'default';
  if (!support) {
    const positive = normalized === 'arrived' || normalized === 'serviced';
    const metrics = [
      ['Planned arrival', planned], ['Actual arrival', arrived],
      ['Departure', departed], ['Delivery proof', proofLabel],
    ];
    return <>
      <Stack direction="row" alignItems="center" justifyContent="space-between" gap={1} flexWrap="wrap">
        <Typography component="h2" sx={{ fontSize: { xs: 20, md: 23 }, fontWeight: 700, letterSpacing: '-0.025em' }}>
          Stop {sequence}{stopCount ? ' of ' + stopCount : ''}
        </Typography>
        <Stack direction="row" alignItems="center" gap={0.75} sx={{ color: positive ? 'primary.main' : 'text.primary', fontWeight: 650 }}>
          {positive && <CheckCircle fontSize="small" />}
          {readableStatus(status)}
        </Stack>
      </Stack>
      <Typography variant="body2" color="text.secondary" title={jobId} sx={{ mt: 0.25 }}>{jobLabel}</Typography>
      <Box component="dl" sx={{
        m: 0, py: { xs: 2, md: 2.5 }, display: 'grid', rowGap: 2, gridTemplateColumns: { xs: 'repeat(2, minmax(0, 1fr))', sm: 'repeat(4, minmax(0, 1fr))' },
        '& > div': { pr: 1 },
        '& > div:nth-of-type(even), & > div:nth-of-type(3)': { borderLeft: '1px solid', borderColor: 'divider', pl: { xs: 1.5, md: 3 } },
        '& > div:nth-of-type(3)': { borderLeftWidth: { xs: 0, sm: 1 }, pl: { xs: 0, sm: 1.5, md: 3 } },
      }}>
        {metrics.map(([label, value], i) => <Box key={label}>
          <Typography component="dt" variant="body2" sx={{ color: 'text.secondary', fontWeight: 550 }}>{label}</Typography>
          <Box component="dd" sx={{ m: 0, mt: 0.5, fontSize: { xs: 16, md: 19 }, fontWeight: 650, lineHeight: 1.3, fontVariantNumeric: 'tabular-nums' }}>
            {value || 'Not recorded'}
            {i === 1 && variance != null && Number.isFinite(variance) && (
              <Typography component="span" variant="body2" sx={{ display: 'block', mt: 0.25, fontWeight: 600,
                color: theme => variance > 0 ? (theme.palette.mode === 'dark' ? '#ffa29e' : '#b42318') : 'primary.main' }}>
                {variance === 0 ? 'On time' : Math.abs(variance) + ' min ' + (variance > 0 ? 'late' : 'early')}
              </Typography>
            )}
          </Box>
        </Box>)}
      </Box>
    </>;
  }
  return <Stack spacing={0.5}>
    <Stack direction="row" justifyContent="space-between" alignItems="start" gap={1}>
      <Box sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
        <Typography variant="body1" fontWeight={600}>
          Stop {sequence} · {jobLabel}
        </Typography>
      </Box>
      <Chip label={normalized} color={tone} size="small" />
    </Stack>
    <Typography variant="body2" color="text.secondary">
      Planned: {planned || '—'} · Arrived: {arrived || '—'} · Departed: {departed || '—'}
    </Typography>
    {proofRequired && <Typography variant="caption" color="text.secondary">Proof required</Typography>}
  </Stack>;
}
