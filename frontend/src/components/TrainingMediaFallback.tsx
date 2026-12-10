import { Box, Link } from '@mui/material';
import type { TrainingModule } from '@shared/contracts';

/** The written procedure is on the same page, including on the Driver-only route. */
export function TrainingMediaFallback({ lesson }: { lesson: TrainingModule }) {
  const firstProcedure = lesson.videoChapters[0]?.procedureIds[0];
  return (
    <Box role="status" sx={{ color: '#FFF8ED', mt: 0.8 }}>
      Video unavailable. {firstProcedure && <Link color="inherit" href={`#procedure-title-${firstProcedure}`}>Read the written instructions</Link>}
    </Box>
  );
}
