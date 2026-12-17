import { Button } from '@mui/material';
import { OpenInNewRounded } from '@mui/icons-material';
import { fleetMonitorHref } from './monitorSession';

export default function FleetMapLink() {
  return (
    <Button component="a" size="small" variant="outlined" href={fleetMonitorHref()} target="_blank"
      rel="noopener noreferrer" aria-label="Open fleet map in a new window" endIcon={<OpenInNewRounded />}>
      Open fleet map
    </Button>
  );
}
