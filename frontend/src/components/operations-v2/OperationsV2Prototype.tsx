import { useMemo, useState } from 'react';
import {
  AccountTreeOutlined,
  ArrowForwardOutlined,
  AssignmentIndOutlined,
  BarChartOutlined,
  CalendarTodayOutlined,
  CheckCircleOutlineOutlined,
  DirectionsCarOutlined,
  ErrorOutlineOutlined,
  HelpOutlineOutlined,
  KeyboardArrowDownOutlined,
  LayersOutlined,
  LocalShippingOutlined,
  LocationOnOutlined,
  MoreHorizOutlined,
  NotificationsNoneOutlined,
  OpenInFullOutlined,
  PeopleOutlined,
  PersonOutlineOutlined,
  RouteOutlined,
  SearchOutlined,
  SettingsOutlined,
  TuneOutlined,
  WarningAmberOutlined,
} from '@mui/icons-material';
import {
  Alert,
  Box,
  Button,
  Chip,
  Divider,
  IconButton,
  InputAdornment,
  LinearProgress,
  MenuItem,
  Paper,
  Select,
  Stack,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip,
  Typography,
} from '@mui/material';
import { alpha } from '@mui/material/styles';
import { trovanBrandAssets, trovanColors } from '../../theme/designTokens';
import {
  type OperationsPreviewScreen,
  type OperationsPreviewState,
  type PreviewRoute,
  type RouteHealth,
  previewJobs,
  previewRoutes,
  routesForPreview,
} from './operationsV2Data';

const navItems: { key: OperationsPreviewScreen; label: string; icon: typeof CalendarTodayOutlined }[] = [
  { key: 'today', label: 'Today', icon: CalendarTodayOutlined },
  { key: 'planner', label: 'Plan routes', icon: RouteOutlined },
  { key: 'dispatch', label: 'Dispatch', icon: AccountTreeOutlined },
];

const statusCopy: Record<RouteHealth, { label: string; color: string; soft: string }> = {
  on_time: { label: 'On time', color: '#177C47', soft: '#E9F6EE' },
  at_risk: { label: 'At risk', color: '#AA620A', soft: '#FFF3E2' },
  delayed: { label: 'Delayed', color: '#B42318', soft: '#FEEBEA' },
  unavailable: { label: 'Unavailable', color: '#5D6774', soft: '#EEF1F4' },
};

function AppPanel({ children, sx }: { children: React.ReactNode; sx?: object }) {
  return (
    <Paper
      elevation={0}
      sx={{
        border: '1px solid',
        borderColor: 'divider',
        borderRadius: 1,
        overflow: 'hidden',
        bgcolor: 'background.paper',
        ...sx,
      }}
    >
      {children}
    </Paper>
  );
}

function HealthChip({ health }: { health: RouteHealth }) {
  const copy = statusCopy[health];
  return (
    <Chip
      size="small"
      icon={<Box component="span" sx={{ width: 7, height: 7, borderRadius: '50%', bgcolor: copy.color }} />}
      label={copy.label}
      sx={{
        height: 25,
        bgcolor: copy.soft,
        color: copy.color,
        fontWeight: 800,
        '& .MuiChip-icon': { ml: 1, mr: -0.25 },
      }}
    />
  );
}

function PreviewMap({ selectedRouteId }: { selectedRouteId?: string }) {
  const routeLines = [
    { id: 'Route 01', color: '#B87333', d: 'M 80 220 C 150 170, 150 85, 240 92 S 380 180, 455 103 S 590 104, 650 54' },
    { id: 'Route 02', color: '#3678C8', d: 'M 85 275 C 180 245, 220 345, 320 292 S 520 323, 615 235' },
    { id: 'Route 03', color: '#22885A', d: 'M 132 120 C 210 140, 260 172, 310 132 S 490 142, 550 118' },
  ];
  return (
    <Box
      aria-label="Sample route map"
      sx={{
        position: 'relative',
        minHeight: { xs: 250, md: 330 },
        overflow: 'hidden',
        bgcolor: '#E7ECE9',
        backgroundImage: 'linear-gradient(33deg, transparent 49%, rgba(255,255,255,.8) 50%, transparent 51%), linear-gradient(-21deg, transparent 49%, rgba(255,255,255,.7) 50%, transparent 51%), radial-gradient(circle at 68% 18%, rgba(124,184,226,.45) 0 9%, transparent 9.3%)',
        backgroundSize: '72px 72px, 104px 104px, 100% 100%',
      }}
    >
      <Typography sx={{ position: 'absolute', top: 18, left: 18, color: '#607078', fontSize: 12, letterSpacing: '.08em', fontWeight: 800 }}>KANSAS CITY · SAMPLE MAP</Typography>
      <svg viewBox="0 0 720 390" width="100%" height="100%" preserveAspectRatio="none" aria-hidden="true" style={{ position: 'absolute', inset: 0 }}>
        {routeLines.map((route, index) => (
          <g key={route.id} opacity={!selectedRouteId || selectedRouteId === route.id ? 1 : .3}>
            <path d={route.d} fill="none" stroke="#FFF" strokeWidth="9" opacity=".82" />
            <path d={route.d} fill="none" stroke={route.color} strokeWidth={selectedRouteId === route.id ? 6 : 4} strokeLinecap="round" />
            {[0, 1, 2, 3].map((point) => (
              <circle key={point} cx={140 + index * 90 + point * 74} cy={108 + ((point * 59 + index * 53) % 188)} r="9" fill={route.color} stroke="#FFF" strokeWidth="3" />
            ))}
          </g>
        ))}
      </svg>
      <Stack direction="row" spacing={0.75} sx={{ position: 'absolute', right: 14, top: 14 }}>
        <Tooltip title="Map layers"><IconButton aria-label="Map layers" size="small" sx={{ bgcolor: '#fff', border: '1px solid', borderColor: 'divider' }}><LayersOutlined fontSize="small" /></IconButton></Tooltip>
        <Tooltip title="Expand map"><IconButton aria-label="Expand map" size="small" sx={{ bgcolor: '#fff', border: '1px solid', borderColor: 'divider' }}><OpenInFullOutlined fontSize="small" /></IconButton></Tooltip>
      </Stack>
      <Box sx={{ position: 'absolute', bottom: 15, left: 16, px: 1, py: .5, borderRadius: 1, bgcolor: alpha('#fff', .92), color: '#52626B', fontSize: 11, fontWeight: 750 }}>Synthetic map preview — not live routing data</Box>
    </Box>
  );
}

function SummaryStrip({ screen }: { screen: OperationsPreviewScreen }) {
  const items = screen === 'planner'
    ? [['24', 'stops'], ['3', 'route drafts'], ['4', 'unassigned'], ['2', 'need review']]
    : screen === 'dispatch'
      ? [['8', 'active routes'], ['64 / 96', 'stops complete'], ['3', 'need attention'], ['12 sec', 'last updated']]
      : [['96', 'stops today'], ['64', 'completed'], ['8', 'active routes'], ['3', 'need attention']];
  return (
    <AppPanel>
      <Box sx={{ display: 'grid', gridTemplateColumns: { xs: 'repeat(2, 1fr)', sm: 'repeat(4, 1fr)' } }}>
        {items.map(([value, label], index) => (
          <Box key={label} sx={{ px: { xs: 1.5, md: 2.5 }, py: 1.3, borderLeft: index ? '1px solid' : 'none', borderColor: 'divider', minWidth: 0 }}>
            <Typography component="div" sx={{ color: label.includes('attention') || label.includes('review') ? trovanColors.copper[600] : 'text.primary', fontWeight: 850, fontSize: { xs: 18, md: 22 }, lineHeight: 1 }}>{value}</Typography>
            <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 650 }}>{label}</Typography>
          </Box>
        ))}
      </Box>
    </AppPanel>
  );
}

function TopBar({ state, onStateChange }: { state: OperationsPreviewState; onStateChange: (state: OperationsPreviewState) => void }) {
  return (
    <Box component="header" sx={{ minHeight: 68, px: { xs: 1.5, md: 3 }, borderBottom: '1px solid', borderColor: 'divider', bgcolor: alpha('#fff', .96), display: 'flex', alignItems: 'center', gap: { xs: .75, md: 1.5 }, position: 'sticky', top: 0, zIndex: 5 }}>
      <Typography sx={{ fontWeight: 850, whiteSpace: 'nowrap', fontSize: { xs: 14, md: 16 } }}>Sample workspace</Typography>
      <KeyboardArrowDownOutlined fontSize="small" />
      <Stack direction="row" spacing={.75} alignItems="center" sx={{ ml: 'auto', color: 'text.secondary', display: { xs: 'none', sm: 'flex' } }}><CalendarTodayOutlined fontSize="small" /><Typography variant="body2">Sep 8, 2026</Typography></Stack>
      <TextField size="small" placeholder="Search customers, routes, or jobs…" sx={{ width: { xs: 0, lg: 310 }, display: { xs: 'none', lg: 'block' } }} InputProps={{ startAdornment: <InputAdornment position="start"><SearchOutlined fontSize="small" /></InputAdornment> }} />
      <Tooltip title="Notifications"><IconButton aria-label="Notifications" size="small"><NotificationsNoneOutlined /></IconButton></Tooltip>
      <Box aria-label="Sample user Logan Morgan" sx={{ width: 34, height: 34, borderRadius: '50%', bgcolor: '#E6E8EA', display: 'grid', placeItems: 'center', fontSize: 12, fontWeight: 850 }}>LM</Box>
      <Select aria-label="Preview state" value={state} size="small" onChange={(event) => onStateChange(event.target.value as OperationsPreviewState)} sx={{ minWidth: { xs: 84, md: 104 }, fontSize: 12, display: { xs: 'none', sm: 'block' } }}>
        <MenuItem value="ready">Ready</MenuItem><MenuItem value="loading">Loading</MenuItem><MenuItem value="empty">Empty</MenuItem><MenuItem value="error">Error</MenuItem><MenuItem value="stale">Stale</MenuItem><MenuItem value="readOnly">Read only</MenuItem><MenuItem value="dense">Dense</MenuItem>
      </Select>
      <Chip label="SAMPLE" size="small" sx={{ fontSize: 10, fontWeight: 850, bgcolor: alpha(trovanColors.copper[500], .12), color: trovanColors.copper[700], display: { xs: 'none', md: 'flex' } }} />
    </Box>
  );
}

const passiveNavItems = [
  ['Jobs', LocalShippingOutlined],
  ['Customers', PeopleOutlined],
  ['Drivers', PersonOutlineOutlined],
  ['Vehicles', DirectionsCarOutlined],
  ['Reports', BarChartOutlined],
] as const;

function PrototypeNav({ screen, onScreenChange }: { screen: OperationsPreviewScreen; onScreenChange: (screen: OperationsPreviewScreen) => void }) {
  return (
    <Box component="aside" sx={{ width: 256, flex: '0 0 auto', bgcolor: '#06101C', color: '#EEF4F8', display: { xs: 'none', md: 'flex' }, flexDirection: 'column', minHeight: '100vh', p: 1.75 }}>
      <Box component="img" src={trovanBrandAssets.primaryLockupCrop} alt="Trovan" sx={{ width: 196, height: 64, objectFit: 'contain', objectPosition: 'left center', mb: 3.4 }} />
      <Typography sx={{ px: 1.1, mb: .65, color: alpha('#fff', .5), fontSize: 10.5, letterSpacing: '.12em', fontWeight: 850 }}>DAILY WORK</Typography>
      <Stack spacing={.35}>
        {navItems.map(({ key, label, icon: Icon }) => {
          const active = key === screen;
          return <Button key={key} startIcon={<Icon />} onClick={() => onScreenChange(key)} sx={{ justifyContent: 'flex-start', color: active ? '#FFF7F0' : alpha('#fff', .78), bgcolor: active ? alpha(trovanColors.copper[500], .78) : 'transparent', borderRadius: 1, minHeight: 44, px: 1.3, fontSize: 14, '&:hover': { bgcolor: active ? alpha(trovanColors.copper[500], .9) : alpha('#fff', .07) } }}>{label}</Button>;
        })}
      </Stack>
      <Divider sx={{ borderColor: alpha('#fff', .12), my: 2 }} />
      <Typography sx={{ px: 1.1, mb: .65, color: alpha('#fff', .5), fontSize: 10.5, letterSpacing: '.12em', fontWeight: 850 }}>MANAGE</Typography>
      {passiveNavItems.map(([label, Icon]) => <Button key={label} disabled startIcon={<Icon />} sx={{ justifyContent: 'flex-start', color: `${alpha('#fff', .54)} !important`, minHeight: 40, px: 1.3, fontSize: 14 }}>{label}</Button>)}
      <Box sx={{ mt: 'auto' }}><Divider sx={{ borderColor: alpha('#fff', .12), mb: 1.2 }} /><Button disabled startIcon={<SettingsOutlined />} sx={{ justifyContent: 'flex-start', color: `${alpha('#fff', .68)} !important`, minHeight: 40, px: 1.3, fontSize: 14 }}>Settings</Button><Button disabled startIcon={<HelpOutlineOutlined />} sx={{ justifyContent: 'flex-start', color: `${alpha('#fff', .68)} !important`, minHeight: 40, px: 1.3, fontSize: 14 }}>Help</Button><Typography variant="caption" display="block" sx={{ px: 1.3, mt: 1.1, color: alpha('#fff', .42) }}>SAMPLE DATA · REVIEW ONLY</Typography></Box>
    </Box>
  );
}

function PageHeader({ screen, state }: { screen: OperationsPreviewScreen; state: OperationsPreviewState }) {
  const copy = screen === 'today'
    ? { title: 'Today', subtitle: 'Here’s what needs your attention.', action: 'Open dispatch' }
    : screen === 'planner'
      ? { title: 'Plan routes', subtitle: 'Build a route day worth reviewing.', action: 'Optimize routes' }
      : { title: 'Live dispatch', subtitle: 'Keep the day moving. Start with what needs attention.', action: 'Review routes' };
  return (
    <Box sx={{ display: 'flex', gap: 2, justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap' }}>
      <Box><Typography component="h1" sx={{ m: 0, fontSize: { xs: 28, md: 38 }, lineHeight: 1.12, letterSpacing: '-.045em', fontWeight: 850 }}>{copy.title}</Typography><Typography sx={{ mt: .55, color: 'text.secondary', fontSize: { xs: 15, md: 18 } }}>{copy.subtitle}</Typography>{screen === 'today' ? <Stack direction="row" spacing={1.25} divider={<Divider orientation="vertical" flexItem />} sx={{ mt: 1.7, color: 'text.secondary', flexWrap: 'wrap' }}><Stack direction="row" spacing={.75} alignItems="center"><CalendarTodayOutlined fontSize="small" /><Typography fontWeight={750} color="text.primary">Tuesday, September 8</Typography></Stack><Stack direction="row" spacing={.75} alignItems="center"><LocationOnOutlined fontSize="small" /><Typography fontWeight={750} color="text.primary">Kansas City depot</Typography></Stack></Stack> : null}</Box>
      <Stack spacing={.7} alignItems="flex-end"><Button variant="contained" endIcon={<ArrowForwardOutlined />} disabled={state === 'readOnly' || state === 'loading'} sx={{ bgcolor: trovanColors.copper[500], px: 2, '&:hover': { bgcolor: trovanColors.copper[600] } }}>{copy.action}</Button><Typography variant="caption" sx={{ color: 'text.secondary', letterSpacing: '.06em', fontSize: 10 }}>DESIGN CONCEPT · SAMPLE DATA</Typography></Stack>
    </Box>
  );
}

function StateMessage({ state, noun }: { state: OperationsPreviewState; noun: string }) {
  if (state === 'loading') return <AppPanel sx={{ p: 3 }}><Typography fontWeight={800}>Loading {noun}…</Typography><LinearProgress sx={{ mt: 1.3 }} /></AppPanel>;
  if (state === 'empty') return <AppPanel sx={{ minHeight: 240, display: 'grid', placeItems: 'center', p: 3, textAlign: 'center' }}><Box><RouteOutlined sx={{ fontSize: 34, color: 'text.secondary' }} /><Typography sx={{ mt: 1, fontWeight: 850 }}>No {noun} yet</Typography><Typography variant="body2" color="text.secondary" sx={{ mt: .5 }}>This state gives operators a clear next step without creating sample records.</Typography></Box></AppPanel>;
  if (state === 'error') return <Alert severity="error" action={<Button color="inherit" size="small">Retry</Button>}>We couldn’t load {noun}. No values are being treated as current.</Alert>;
  return null;
}

function TodayScreen({ state, setScreen }: { state: OperationsPreviewState; setScreen: (screen: OperationsPreviewScreen) => void }) {
  const message = StateMessage({ state, noun: 'today’s operations' });
  if (message) return <>{message}</>;
  return <Stack spacing={2}><SummaryStrip screen="today" />{state === 'stale' ? <Alert severity="warning">Last confirmed update was 8 minutes ago. Route status may be out of date.</Alert> : null}<Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', lg: '1.2fr .8fr' }, gap: 2 }}><Stack spacing={2}><AppPanel><Box sx={{ p: 2, pb: .5, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}><Typography fontWeight={850} fontSize={18}>Needs attention</Typography><Chip label="3 items" size="small" sx={{ bgcolor: '#FEEBEA', color: '#B42318', fontWeight: 800 }} /></Box>{[['Route 04 is running 18 min late', 'Liam Cole · Central Pharmacy next', 'Review route', 'dispatch'], ['Route 09 needs a driver', 'Draft route · Departure 12:00 PM', 'Assign driver', 'planner'], ['2 delivery records need review', 'Missing proof details', 'Review records', 'dispatch']].map(([title, detail, action, destination], index) => <Box key={title} sx={{ px: 2, py: 1.55, borderTop: '1px solid', borderColor: 'divider', display: 'flex', gap: 1.25, alignItems: 'center' }}><Box sx={{ color: index === 0 ? '#B42318' : trovanColors.copper[600] }}>{index === 0 ? <WarningAmberOutlined /> : index === 1 ? <AssignmentIndOutlined /> : <ErrorOutlineOutlined />}</Box><Box sx={{ flex: 1, minWidth: 0 }}><Typography fontWeight={800}>{title}</Typography><Typography variant="body2" color="text.secondary">{detail}</Typography></Box><Button size="small" endIcon={<ArrowForwardOutlined />} onClick={() => setScreen(destination as OperationsPreviewScreen)}>{action}</Button></Box>)}</AppPanel><RouteProgressTable routes={previewRoutes.slice(0, 4)} /></Stack><Stack spacing={2}><AppPanel><Box sx={{ px: 2, py: 1.3, borderBottom: '1px solid', borderColor: 'divider' }}><Typography fontWeight={850}>On the road</Typography></Box><PreviewMap selectedRouteId="Route 04" /></AppPanel><AppPanel><Box sx={{ p: 2 }}><Typography fontWeight={850}>Latest activity</Typography><Stack spacing={1.3} sx={{ mt: 1.6 }}>{['10:44  Dispatch acknowledged Route 04 delay', '10:42  Delivery completed · Route 01', '10:38  Route 03 driver update'].map((event) => <Typography key={event} variant="body2" color="text.secondary">{event}</Typography>)}</Stack></Box></AppPanel></Stack></Box></Stack>;
}

function RouteProgressTable({ routes }: { routes: PreviewRoute[] }) {
  return <AppPanel><Box sx={{ px: 2, py: 1.3, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}><Typography fontWeight={850} fontSize={18}>Route progress</Typography><Button size="small" endIcon={<ArrowForwardOutlined />}>View all routes</Button></Box><Box sx={{ overflowX: 'auto' }}><Box component="table" sx={{ borderCollapse: 'collapse', width: '100%', minWidth: 560, '& th': { textAlign: 'left', color: 'text.secondary', fontSize: 11, letterSpacing: '.04em', fontWeight: 800, px: 2, py: 1, borderTop: '1px solid', borderColor: 'divider' }, '& td': { px: 2, py: 1.15, borderTop: '1px solid', borderColor: 'divider', fontSize: 13.5 } }}><thead><tr><th>ROUTE</th><th>DRIVER</th><th>STOPS</th><th>STATUS</th><th>ETA</th></tr></thead><tbody>{routes.map((route) => <tr key={route.id}><td><Typography fontWeight={800} fontSize="inherit">{route.id}</Typography></td><td>{route.driver}</td><td>{route.progress}</td><td><HealthChip health={route.health} /></td><td>{route.eta}</td></tr>)}</tbody></Box></Box></AppPanel>;
}

function PlannerScreen({ state }: { state: OperationsPreviewState }) {
  const message = StateMessage({ state, noun: 'route planning data' });
  const [selectedJobId, setSelectedJobId] = useState('job-river-market');
  const selectedJob = previewJobs.find((job) => job.id === selectedJobId) ?? null;
  if (message) return <>{message}</>;
  return <Stack spacing={2}><Box sx={{ display: 'flex', gap: 1.5, alignItems: 'center', flexWrap: 'wrap' }}><Stack direction="row" spacing={1} alignItems="center"><Chip label="1" size="small" /><Typography variant="body2" color="text.secondary">Import</Typography><Divider flexItem orientation="vertical" /></Stack><Stack direction="row" spacing={1} alignItems="center"><Chip label="2" size="small" sx={{ bgcolor: trovanColors.copper[500], color: '#fff' }} /><Typography variant="body2" fontWeight={800}>Build plan</Typography><Divider flexItem orientation="vertical" /></Stack><Stack direction="row" spacing={1} alignItems="center"><Chip label="3" size="small" /><Typography variant="body2" color="text.secondary">Review & publish</Typography></Stack><Typography variant="caption" color="text.secondary" sx={{ ml: { md: 'auto' } }}>Draft preview · no changes can be saved here</Typography></Box><SummaryStrip screen="planner" />{state === 'stale' ? <Alert severity="warning">The selected job data is stale. Review current details before any live action.</Alert> : null}<Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', lg: '230px minmax(0, 1fr) 280px' }, gap: 1.5, minHeight: 590 }}><AppPanel sx={{ minWidth: 0 }}><Box sx={{ p: 1.5, borderBottom: '1px solid', borderColor: 'divider' }}><Typography fontWeight={850}>Unassigned · 4</Typography><TextField fullWidth size="small" placeholder="Search jobs" sx={{ mt: 1.2 }} InputProps={{ startAdornment: <InputAdornment position="start"><SearchOutlined fontSize="small" /></InputAdornment> }} /></Box><Stack divider={<Divider />} sx={{ maxHeight: { lg: 520 }, overflowY: 'auto' }}>{previewJobs.map((job) => <Box key={job.id} component="button" type="button" onClick={() => setSelectedJobId(job.id)} sx={{ border: 0, bgcolor: selectedJobId === job.id ? alpha(trovanColors.copper[500], .08) : 'transparent', cursor: 'pointer', textAlign: 'left', borderLeft: '3px solid', borderLeftColor: selectedJobId === job.id ? trovanColors.copper[500] : 'transparent', px: 1.4, py: 1.35, '&:focus-visible': { outline: `2px solid ${trovanColors.copper[500]}`, outlineOffset: -2 } }}><Typography fontWeight={800} fontSize={13.5}>{job.customer}</Typography><Typography variant="caption" display="block" color="text.secondary" sx={{ mt: .25 }}>{job.window}</Typography><Typography variant="caption" display="block" color="text.secondary" sx={{ mt: .2 }}>{job.requirement}</Typography></Box>)}</Stack></AppPanel><Stack spacing={1.5} sx={{ minWidth: 0 }}><AppPanel sx={{ flex: 1 }}><PreviewMap selectedRouteId="Route 01" /></AppPanel><AppPanel><Box sx={{ px: 1.6, py: 1.15, display: 'flex', alignItems: 'center', gap: 1 }}><KeyboardArrowDownOutlined /><Typography fontWeight={850}>Route 01</Typography><Typography variant="body2" color="text.secondary">· Maya Chen · 8 stops</Typography></Box><Divider /><Box sx={{ display: 'flex', overflowX: 'auto', gap: 1, px: 1.4, py: 1.4 }}>{previewRoutes[0].stops.map((stop, index) => <Box key={stop} sx={{ minWidth: 100, border: '1px solid', borderColor: index === 0 ? trovanColors.copper[300] : 'divider', borderRadius: 1.25, p: 1 }}><Chip label={index + 1} size="small" sx={{ height: 20, bgcolor: index === 0 ? trovanColors.copper[500] : '#EEF1F4', color: index === 0 ? '#FFF' : 'text.primary', fontWeight: 800 }} /><Typography sx={{ mt: .7, fontSize: 12, fontWeight: 800, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{stop}</Typography><Typography variant="caption" color="text.secondary">{index === 0 ? '8:00 AM' : `${8 + index}:25 AM`}</Typography></Box>)}</Box></AppPanel></Stack><AppPanel sx={{ minWidth: 0 }}><Box sx={{ p: 1.75 }}><Stack direction="row" alignItems="center" justifyContent="space-between"><Typography fontWeight={850} fontSize={18}>{selectedJob?.customer ?? 'No selection'}</Typography><IconButton aria-label="More selected job actions" size="small"><MoreHorizOutlined /></IconButton></Stack>{selectedJob ? <><Chip label="Unassigned stop" size="small" sx={{ mt: 1, fontWeight: 750 }} /><Stack spacing={1.05} sx={{ mt: 2 }}><Detail icon={<LocationOnOutlined />} label="Address" value={selectedJob.address} /><Detail icon={<CalendarTodayOutlined />} label="Time window" value={selectedJob.window} /><Detail icon={<TuneOutlined />} label="Requirement" value={selectedJob.requirement} /></Stack><Alert icon={<WarningAmberOutlined />} severity="warning" sx={{ mt: 2, alignItems: 'flex-start' }}><Typography fontWeight={800} fontSize={13}>Time window needs review</Typography><Typography variant="caption">Confirm this stop can be served within the proposed window.</Typography></Alert><Button fullWidth variant="outlined" disabled={state === 'readOnly'} startIcon={<RouteOutlined />} sx={{ mt: 2 }}>Add to Route 01</Button></> : <Typography color="text.secondary" sx={{ mt: 2 }}>Select a job to inspect its details.</Typography>}</Box></AppPanel></Box><Alert severity="warning" icon={<WarningAmberOutlined />} action={<Button color="inherit" size="small" endIcon={<ArrowForwardOutlined />}>Review plan</Button>}><Typography fontWeight={800}>2 issues to review before publishing</Typography><Typography variant="body2">One stop has a time-window conflict and one unassigned stop has special requirements.</Typography></Alert></Stack>;
}

function Detail({ icon, label, value }: { icon: React.ReactNode; label: string; value: string }) {
  return <Stack direction="row" spacing={1} alignItems="flex-start"><Box sx={{ mt: .1, color: trovanColors.copper[600], display: 'grid', placeItems: 'center' }}>{icon}</Box><Box sx={{ minWidth: 0 }}><Typography variant="caption" color="text.secondary" display="block">{label}</Typography><Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>{value}</Typography></Box></Stack>;
}

function DispatchScreen({ state }: { state: OperationsPreviewState }) {
  const message = StateMessage({ state, noun: 'live dispatch data' });
  const [attentionOnly, setAttentionOnly] = useState(false);
  const [selectedRouteId, setSelectedRouteId] = useState('Route 04');
  const routes = useMemo(() => routesForPreview(state, attentionOnly), [state, attentionOnly]);
  const selectedRoute = routes.find((route) => route.id === selectedRouteId) ?? routes[0] ?? null;
  if (message) return <>{message}</>;
  return <Stack spacing={2}><SummaryStrip screen="dispatch" />{state === 'stale' ? <Alert severity="warning">Route updates have not been confirmed for 8 minutes. Do not treat ETA values as current.</Alert> : null}<Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', xl: 'minmax(0, 1fr) 310px' }, gap: 1.5 }}><Stack spacing={1.5} sx={{ minWidth: 0 }}><AppPanel><Box sx={{ p: 1.5, display: 'flex', gap: 1, alignItems: 'center', flexWrap: 'wrap', borderBottom: '1px solid', borderColor: 'divider' }}><Typography fontWeight={850} fontSize={18} sx={{ mr: 'auto' }}>Routes</Typography><ToggleButtonGroup size="small" exclusive value={attentionOnly ? 'attention' : 'all'} onChange={(_, value) => value && setAttentionOnly(value === 'attention')} aria-label="Route filter"><ToggleButton value="all">All routes</ToggleButton><ToggleButton value="attention">Needs attention</ToggleButton></ToggleButtonGroup><TextField size="small" placeholder="Search routes" sx={{ width: { xs: '100%', sm: 210 } }} InputProps={{ startAdornment: <InputAdornment position="start"><SearchOutlined fontSize="small" /></InputAdornment> }} /></Box><Box sx={{ overflowX: 'auto' }}><Box component="table" sx={{ width: '100%', minWidth: 690, borderCollapse: 'collapse', '& th': { textAlign: 'left', py: 1, px: 1.5, color: 'text.secondary', fontSize: 11, letterSpacing: '.04em', borderBottom: '1px solid', borderColor: 'divider' }, '& td': { px: 1.5, py: 1.1, borderBottom: '1px solid', borderColor: 'divider', fontSize: 13.5 } }}><thead><tr><th>ROUTE</th><th>DRIVER</th><th>PROGRESS</th><th>NEXT STOP</th><th>ETA</th><th>STATUS</th></tr></thead><tbody>{routes.map((route) => <tr key={route.id} onClick={() => setSelectedRouteId(route.id)} style={{ cursor: 'pointer', background: selectedRoute?.id === route.id ? '#FFF7F0' : undefined }}><td><Typography fontWeight={850} fontSize="inherit">{route.id}</Typography></td><td>{route.driver}</td><td><Stack direction="row" spacing={.8} alignItems="center"><LinearProgress variant="determinate" value={Number(route.progress.split('/')[0].trim()) / 12 * 100} sx={{ width: 72, height: 6, borderRadius: 3 }} /><span>{route.progress}</span></Stack></td><td>{route.nextStop}</td><td>{route.eta}</td><td><HealthChip health={route.health} /></td></tr>)}</tbody></Box></Box>{attentionOnly && routes.length === 0 ? <Typography color="text.secondary" sx={{ p: 2 }}>No routes currently need attention.</Typography> : null}</AppPanel><AppPanel><PreviewMap selectedRouteId={selectedRoute?.id} /></AppPanel></Stack><RouteInspector route={selectedRoute} state={state} /></Box></Stack>;
}

function RouteInspector({ route, state }: { route: PreviewRoute | null; state: OperationsPreviewState }) {
  return <AppPanel sx={{ minHeight: 430 }}><Box sx={{ p: 2 }}>{route ? <><Stack direction="row" justifyContent="space-between" gap={1}><Box><Typography fontWeight={850} fontSize={20}>{route.id}</Typography><Typography variant="body2" color="text.secondary">{route.driver} · Sample vehicle</Typography></Box><HealthChip health={route.health} /></Stack><Divider sx={{ my: 2 }} /><Stack spacing={1.35}><Detail icon={<LocationOnOutlined />} label="Next stop" value={route.nextStop} /><Detail icon={<CalendarTodayOutlined />} label="ETA" value={route.eta} /><Detail icon={<CheckCircleOutlineOutlined />} label="Progress" value={`${route.progress} stops completed`} /></Stack><Divider sx={{ my: 2 }} /><Typography fontWeight={850}>Timeline</Typography><Stack spacing={1.2} sx={{ mt: 1.3 }}><Typography variant="body2"><strong>10:42</strong> Driver reported a delay</Typography><Typography variant="body2"><strong>10:44</strong> Dispatch acknowledged the update</Typography></Stack><Stack spacing={1} sx={{ mt: 2.2 }}><Button variant="contained" disabled={state === 'readOnly'} sx={{ bgcolor: trovanColors.copper[500], '&:hover': { bgcolor: trovanColors.copper[600] } }}>Contact driver</Button><Button variant="outlined" disabled={state === 'readOnly'}>Review reassignment</Button></Stack><Typography variant="caption" display="block" color="text.secondary" sx={{ mt: 1.4 }}>Buttons are deliberately non-functional in this presentation-only preview.</Typography></> : <Typography color="text.secondary">Select a route to inspect current details.</Typography>}</Box></AppPanel>;
}

export default function OperationsV2Prototype() {
  const [screen, setScreen] = useState<OperationsPreviewScreen>('today');
  const [state, setState] = useState<OperationsPreviewState>('ready');
  return <Box sx={{ minHeight: '100vh', bgcolor: '#F5F5F2', display: 'flex', color: '#132332' }}><PrototypeNav screen={screen} onScreenChange={setScreen} /><Box sx={{ minWidth: 0, flex: 1 }}><TopBar state={state} onStateChange={setState} /><Box component="nav" aria-label="Preview navigation" sx={{ display: { xs: 'flex', md: 'none' }, gap: .5, px: 1.25, py: 1, overflowX: 'auto', borderBottom: '1px solid', borderColor: 'divider', bgcolor: '#fff' }}>{navItems.map(({ key, label, icon: Icon }) => <Button key={key} size="small" startIcon={<Icon fontSize="small" />} variant={screen === key ? 'contained' : 'text'} onClick={() => setScreen(key)} sx={screen === key ? { whiteSpace: 'nowrap', bgcolor: trovanColors.copper[500], '&:hover': { bgcolor: trovanColors.copper[600] } } : { whiteSpace: 'nowrap' }}>{label}</Button>)}</Box><Box component="main" sx={{ mx: 'auto', maxWidth: 1540, p: { xs: 1.5, md: 2.5, xl: 3.5 } }}><Stack spacing={2.25}><PageHeader screen={screen} state={state} />{screen === 'today' ? <TodayScreen state={state} setScreen={setScreen} /> : screen === 'planner' ? <PlannerScreen state={state} /> : <DispatchScreen state={state} />}</Stack></Box></Box></Box>;
}
