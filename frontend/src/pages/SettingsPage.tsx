import { useEffect, useMemo, useState } from 'react';
import { Link as RouterLink, useLocation, useNavigate } from '../router';
import { AssistedPilotChecklist } from '../components/AssistedPilotChecklist';
import type { SvgIconComponent } from '@mui/icons-material';
import {
  ApartmentOutlined as ApartmentOutlinedIcon,
  CreditCardOutlined as CreditCardOutlinedIcon,
  GroupsOutlined as GroupsOutlinedIcon,
  HubOutlined as HubOutlinedIcon,
  PaletteOutlined as PaletteOutlinedIcon,
  ShieldOutlined as ShieldOutlinedIcon,
  TuneOutlined as TuneOutlinedIcon,
  VpnKeyOutlined as VpnKeyOutlinedIcon,
} from '@mui/icons-material';
import {
  Alert,
  Box,
  Button,
  FormControlLabel,
  Grid,
  List,
  ListItem,
  ListItemText,
  MenuItem,
  Stack,
  Switch,
  TextField,
  Typography,
} from '@mui/material';
import { alpha, useTheme } from '@mui/material/styles';
import { PageHeader } from '../components/PageHeader';
import { StatusPill, type StatusPillTone } from '../components/StatusPill';
import { SurfacePanel } from '../components/SurfacePanel';
import {
  useAuthConfigQuery,
  useAuthSessionsQuery,
  isAuthBypassed,
  useRevokeAuthSessionMutation,
} from '../services/api.session';
import { useAuditOverviewQuery } from '../services/auditApi';
import { useDriversQuery, useVehiclesQuery } from '../services/fleetApi';
import {
  useCreateOrganizationInvitationMutation,
  useCreateOrganizationMutation,
  useCurrentOrganizationQuery,
  useOrganizationInvitationsQuery,
  useOrganizationMembersQuery,
  useOrganizationsQuery,
  invitationDeliveryFeedback,
  useRevokeOrganizationInvitationMutation,
  useUpdateCurrentOrganizationSettingsMutation,
} from '../services/organizationsApi';
import {
  useApiKeysQuery,
  useCreateApiKeyMutation,
  useCreateWebhookMutation,
  usePlatformOverviewQuery,
  useReplayWebhookDeliveryMutation,
  useRevokeApiKeyMutation,
  useRotateWebhookSecretMutation,
  useWebhookDeliveriesQuery,
  useWebhooksQuery,
  useUpdateWebhookMutation,
  webhookReplayFeedback,
} from '../services/platformApi';
import { useBillingOverviewQuery } from '../services/subscriptionsApi';
import { useTrackingReadinessQuery } from '../services/trackingApi';
import { useNotificationsOverviewQuery } from '../services/notificationsApi';
import { getErrorMessage, type TrackingReadiness } from '../services/api.types';
import { trovanColors } from '../theme/designTokens';

const roles = ['OWNER', 'ADMIN', 'DISPATCHER', 'VIEWER', 'DRIVER'];
const webhookEventOptions = [
  'job.created',
  'job.updated',
  'route.published',
  'route-run.started',
  'route-run.completed',
  'stop.arrived',
  'stop.serviced',
  'stop.failed',
  'proof.captured',
  'exception.opened',
  'exception.acknowledged',
  'exception.resolved',
];
const dividerItemSx = { borderBottom: '1px solid', borderColor: 'divider' } as const;

type SettingsSectionId =
  | 'overview'
  | 'identity'
  | 'brand'
  | 'team'
  | 'security'
  | 'billing'
  | 'platform'
  | 'operations';

type SettingsSectionMeta = {
  id: SettingsSectionId;
  label: string;
  description: string;
  icon: SvgIconComponent;
};

const settingsSections: SettingsSectionMeta[] = [
  {
    id: 'overview',
    label: 'Overview',
    description: 'Workspace status, organization context, and launch readiness.',
    icon: ApartmentOutlinedIcon,
  },
  {
    id: 'identity',
    label: 'Identity',
    description: 'WorkOS wiring, session inventory, and access posture.',
    icon: VpnKeyOutlinedIcon,
  },
  {
    id: 'brand',
    label: 'Brand & Notifications',
    description: 'Branding, public tracking copy, channels, and retention.',
    icon: PaletteOutlinedIcon,
  },
  {
    id: 'team',
    label: 'Team',
    description: 'Members, role assignments, and invitation management.',
    icon: GroupsOutlinedIcon,
  },
  {
    id: 'security',
    label: 'Security',
    description: 'Audit controls, redaction coverage, and recent activity.',
    icon: ShieldOutlinedIcon,
  },
  {
    id: 'billing',
    label: 'Billing',
    description: 'Plan, payment setup and billing contacts.',
    icon: CreditCardOutlinedIcon,
  },
  {
    id: 'platform',
    label: 'Integrations',
    description: 'API keys, webhook endpoints and delivery history.',
    icon: HubOutlinedIcon,
  },
  {
    id: 'operations',
    label: 'Operations',
    description: 'Roles, tracking setup, and operational execution guidance.',
    icon: TuneOutlinedIcon,
  },
];

function SettingsSummaryCard({
  label,
  value,
  note,
  status,
  tone = 'default',
}: {
  label: string;
  value: string;
  note: string;
  status: string;
  tone?: StatusPillTone;
}) {
  return (
    <SurfacePanel variant="subtle" padding={1.45} sx={{ height: '100%' }}>
      <Stack spacing={1}>
        <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={1}>
          <Typography variant="body2" component="div" color="text.secondary">
            {label}
          </Typography>
          <StatusPill label={status} tone={tone} />
        </Stack>
        <Typography variant="h5" component="div">
          {value}
        </Typography>
        <Typography variant="body2" component="div" color="text.secondary">
          {note}
        </Typography>
      </Stack>
    </SurfacePanel>
  );
}

function SettingsSectionButton({
  section,
  active,
  onSelect,
}: {
  section: SettingsSectionMeta;
  active: boolean;
  onSelect: (id: SettingsSectionId) => void;
}) {
  const Icon = section.icon;
  const theme = useTheme();
  const isDark = theme.palette.mode === 'dark';
  const inactiveText = isDark ? alpha('#FFF8ED', 0.82) : alpha(trovanColors.black[900], 0.78);
  const inactiveBg = isDark ? alpha(trovanColors.black[950], 0.22) : alpha('#FFFFFF', 0.52);
  const inactiveHover = isDark ? trovanColors.utility.panelMuted : alpha(trovanColors.copper[100], 0.42);
  const inactiveBorder = isDark ? trovanColors.utility.border : alpha(trovanColors.black[900], 0.13);
  const inactiveBorderStrong = isDark
    ? trovanColors.utility.borderStrong
    : alpha(trovanColors.black[900], 0.18);

  return (
    <Button
      fullWidth
      aria-pressed={active}
      onClick={() => onSelect(section.id)}
      startIcon={<Icon fontSize="small" />}
      sx={{
        justifyContent: 'flex-start',
        alignItems: 'flex-start',
        gap: 1,
        px: 1.05,
        py: 0.95,
        borderRadius: 1.2,
        textTransform: 'none',
        border: '1px solid',
        borderColor: active
          ? alpha(trovanColors.copper[500], 0.3)
          : inactiveBorder,
        bgcolor: active
          ? alpha(trovanColors.copper[500], 0.08)
          : inactiveBg,
        color: active
          ? isDark
            ? trovanColors.copper[300]
            : trovanColors.copper[700]
          : inactiveText,
        '&:hover': {
          bgcolor: active
            ? alpha(trovanColors.copper[500], 0.12)
            : inactiveHover,
          borderColor: active
            ? alpha(trovanColors.copper[500], 0.36)
            : inactiveBorderStrong,
        },
        '& .MuiButton-startIcon': {
          mt: 0.15,
          mr: 0,
        },
      }}
    >
      <Box sx={{ textAlign: 'left', minWidth: 0 }}>
        <Typography variant="body2" component="div" sx={{ fontWeight: 600, color: 'inherit' }}>
          {section.label}
        </Typography>
        <Typography
          variant="caption"
          component="div"
          sx={{
            mt: 0.35,
            color: active ? alpha(trovanColors.copper[700], 0.86) : 'text.secondary',
            whiteSpace: 'normal',
            lineHeight: 1.35,
            display: { xs: 'none', lg: 'block' },
          }}
        >
          {section.description}
        </Typography>
      </Box>
    </Button>
  );
}

export default function SettingsPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const requestedSection = new URLSearchParams(location.search).get('section');
  const activeSection = location.pathname === '/billing' ? 'billing'
    : location.pathname === '/integrations' ? 'platform'
    : settingsSections.find(section => section.id === requestedSection)?.id ?? 'overview';
  const setActiveSection = (id: SettingsSectionId) => {
    if (id === activeSection) return;
    const search = new URLSearchParams(location.search);
    const pathname = id === 'billing' ? '/billing' : id === 'platform' ? '/integrations' : '/settings';
    if (id === 'overview' || pathname !== '/settings') search.delete('section');
    else search.set('section', id);
    navigate({ pathname, search: search.toString(), hash: '' });
  };
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [timezone, setTimezone] = useState('UTC');
  const [brandName, setBrandName] = useState('');
  const [primaryColor, setPrimaryColor] = useState('#0B1324');
  const [accentColor, setAccentColor] = useState('#C87441');
  const [supportEmail, setSupportEmail] = useState('');
  const [supportPhone, setSupportPhone] = useState('');
  const [trackingHeadline, setTrackingHeadline] = useState('');
  const [trackingSubtitle, setTrackingSubtitle] = useState('');
  const [notificationEmailEnabled, setNotificationEmailEnabled] = useState(true);
  const [notificationSmsEnabled, setNotificationSmsEnabled] = useState(false);
  const [notificationReplyToEmail, setNotificationReplyToEmail] = useState('');
  const [defaultNotificationChannel, setDefaultNotificationChannel] = useState<
    'email' | 'sms' | 'both'
  >('email');
  const [notificationScheduledEnabled, setNotificationScheduledEnabled] = useState(true);
  const [notificationOnTheWayEnabled, setNotificationOnTheWayEnabled] = useState(true);
  const [notificationOnTheWayMinutesBefore, setNotificationOnTheWayMinutesBefore] = useState('30');
  const [notificationOnTheWayRequirePreviousCompletion, setNotificationOnTheWayRequirePreviousCompletion] = useState(true);
  const [notificationCompletionEnabled, setNotificationCompletionEnabled] = useState(true);
  const [notificationFailureEnabled, setNotificationFailureEnabled] = useState(true);
  const [completionVarianceThresholdMeters, setCompletionVarianceThresholdMeters] = useState('250');
  const [auditRetentionDays, setAuditRetentionDays] = useState('365');
  const [operationalRetentionDays, setOperationalRetentionDays] = useState('365');
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState('VIEWER');
  const [apiKeyName, setApiKeyName] = useState('');
  const [apiKeyScopes, setApiKeyScopes] = useState(
    'jobs:read,customers:read,drivers:read,vehicles:read,route-runs:read,exceptions:read',
  );
  const [webhookName, setWebhookName] = useState('');
  const [webhookUrl, setWebhookUrl] = useState('');
  const [webhookEvents, setWebhookEvents] = useState(
    'job.created,route-run.completed,proof.captured',
  );
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [inviteFeedback, setInviteFeedback] = useState<ReturnType<typeof invitationDeliveryFeedback> | null>(null);
  const [lastApiKeySecret, setLastApiKeySecret] = useState<string | null>(null);
  const [lastWebhookSecret, setLastWebhookSecret] = useState<string | null>(null);

  const authConfigQuery = useAuthConfigQuery();
  const authSessionsQuery = useAuthSessionsQuery();
  const currentOrganizationQuery = useCurrentOrganizationQuery();
  const organizationsQuery = useOrganizationsQuery();
  const organizationMembersQuery = useOrganizationMembersQuery();
  const organizationInvitationsQuery = useOrganizationInvitationsQuery();
  const driversQuery = useDriversQuery();
  const vehiclesQuery = useVehiclesQuery();
  const trackingReadinessQuery = useTrackingReadinessQuery();
  const auditOverviewQuery = useAuditOverviewQuery();
  const billingOverviewQuery = useBillingOverviewQuery();
  const notificationsOverviewQuery = useNotificationsOverviewQuery();
  const platformOverviewQuery = usePlatformOverviewQuery();
  const apiKeysQuery = useApiKeysQuery();
  const webhooksQuery = useWebhooksQuery();
  const webhookDeliveriesQuery = useWebhookDeliveriesQuery();

  const createOrganizationMutation = useCreateOrganizationMutation();
  const updateSettingsMutation = useUpdateCurrentOrganizationSettingsMutation();
  const revokeSessionMutation = useRevokeAuthSessionMutation();
  const createInvitationMutation = useCreateOrganizationInvitationMutation();
  const revokeInvitationMutation = useRevokeOrganizationInvitationMutation();
  const createApiKeyMutation = useCreateApiKeyMutation();
  const revokeApiKeyMutation = useRevokeApiKeyMutation();
  const createWebhookMutation = useCreateWebhookMutation();
  const updateWebhookMutation = useUpdateWebhookMutation();
  const rotateWebhookSecretMutation = useRotateWebhookSecretMutation();
  const replayWebhookDeliveryMutation = useReplayWebhookDeliveryMutation();

  const currentOrganization = currentOrganizationQuery.data ?? null;
  const organizations = organizationsQuery.data ?? [];
  const members = organizationMembersQuery.data ?? [];
  const invitations = organizationInvitationsQuery.data ?? [];
  const sessions = authSessionsQuery.data ?? [];
  const sessionsPreview = isAuthBypassed();
  const sessionsUnavailable = sessionsPreview || authSessionsQuery.isError || authSessionsQuery.isPending;
  const sessionSummary = sessionsPreview ? 'Live backend required' : authSessionsQuery.isError ? 'Sessions unavailable'
    : authSessionsQuery.isPending ? 'Loading sessions…' : `${sessions.length} recorded sessions`;
  const driverCount = (driversQuery.data ?? []).length;
  const vehicleCount = (vehiclesQuery.data ?? []).length;
  const trackingReadiness: TrackingReadiness | null = trackingReadinessQuery.data ?? null;
  const auditOverview = auditOverviewQuery.data ?? null;
  const billingOverview = billingOverviewQuery.data ?? null;
  const notificationsOverview = notificationsOverviewQuery.data ?? null;
  const smsReady = notificationsOverview?.controls.smsReady === true;
  const platformOverview = platformOverviewQuery.data ?? null;
  const apiKeys = apiKeysQuery.data ?? [];
  const webhooks = webhooksQuery.data ?? [];
  const webhookDeliveries = webhookDeliveriesQuery.data ?? [];
  const authConfig = authConfigQuery.data ?? null;
  const currentSection = settingsSections.find((section) => section.id === activeSection) ?? settingsSections[0];

  useEffect(() => {
    const settings = currentOrganization?.settings;
    const branding = settings?.branding;
    const notifications = settings?.notifications;
    const retention = settings?.retention;
    if (!currentOrganization) {
      return;
    }
    setBrandName(branding?.brandName || currentOrganization.name || '');
    setPrimaryColor(branding?.primaryColor || '#0B1324');
    setAccentColor(branding?.accentColor || '#C87441');
    setSupportEmail(branding?.supportEmail || '');
    setSupportPhone(branding?.supportPhone || '');
    setTrackingHeadline(branding?.trackingHeadline || 'Your delivery is in motion');
    setTrackingSubtitle(
      branding?.trackingSubtitle ||
        'Follow the route live, monitor stop progress, and review delivery proof once the run completes.',
    );
    setNotificationEmailEnabled(notifications?.emailEnabled ?? true);
    setNotificationSmsEnabled(notifications?.smsEnabled ?? false);
    setNotificationReplyToEmail(notifications?.replyToEmail || '');
    setDefaultNotificationChannel(notifications?.defaultChannel || 'email');
    setNotificationScheduledEnabled(notifications?.scheduledEnabled ?? true);
    setNotificationOnTheWayEnabled(notifications?.onTheWayEnabled ?? true);
    setNotificationOnTheWayMinutesBefore(String(notifications?.onTheWayMinutesBefore ?? 30));
    setNotificationOnTheWayRequirePreviousCompletion(
      notifications?.onTheWayRequirePreviousCompletion ?? true,
    );
    setNotificationCompletionEnabled(notifications?.completionEnabled ?? true);
    setNotificationFailureEnabled(notifications?.failureEnabled ?? true);
    setCompletionVarianceThresholdMeters(
      String(notifications?.completionVarianceThresholdMeters ?? 250),
    );
    setAuditRetentionDays(String(retention?.auditDays ?? 365));
    setOperationalRetentionDays(String(retention?.operationalDays ?? 365));
  }, [currentOrganization]);

  const sortedFailedDeliveries = useMemo(
    () => webhookDeliveries.filter((delivery) => delivery.status === 'FAILED').slice(0, 5),
    [webhookDeliveries],
  );

  const summaryCards = useMemo(
    () => [
      {
        label: 'Workspace',
        status: currentOrganization ? 'Selected' : 'Not selected',
        value: currentOrganization?.name || 'No organization',
        note: currentOrganization?.membership
          ? `${currentOrganization.membership.role} access • ${currentOrganization.serviceTimezone || 'UTC'}`
          : 'Create or select an organization to unlock full admin controls.',
        tone: currentOrganization ? 'accent' : 'warning',
      },
      {
        label: 'Identity',
        status: !authConfig ? 'Unavailable' : authConfig.configured ? 'Configured' : 'Not configured',
        value: 'WorkOS',
        note: authConfig ? `${sessionSummary} • ${authConfig.localLoginAllowed ? 'local login allowed' : 'local login disabled'}` : sessionSummary,
        tone: authConfig?.configured ? 'success' : 'warning',
      },
      {
        label: 'Operations',
        status: !trackingReadiness ? 'Unavailable' : trackingReadiness.summary.activeVehicles ? 'Reporting' : 'No reports',
        value: `${driverCount} drivers / ${vehicleCount} vehicles`,
        note: trackingReadiness
          ? `${trackingReadiness.summary.activeVehicles} active telemetry sources`
          : 'Tracking readiness unavailable',
        tone: trackingReadiness?.summary.activeVehicles ? 'success' : 'info',
      },
      {
        label: 'Integrations',
        status: !platformOverview || !billingOverview ? 'Unavailable'
          : platformOverview.controls.signedWebhooksEnabled && billingOverview.stripeConfigured ? 'Configured' : 'Review setup',
        value: platformOverview ? `${platformOverview.apiKeysActive} keys • ${platformOverview.webhooksActive} webhooks` : 'No data',
        note: !billingOverview ? 'Billing setup unavailable'
          : billingOverview.stripeConfigured ? 'Billing provider configured' : 'Billing provider not configured',
        tone:
          platformOverview?.controls.signedWebhooksEnabled && billingOverview?.stripeConfigured
            ? 'success'
            : 'warning',
      },
    ] satisfies Array<{
      label: string;
      value: string;
      note: string;
      status: string;
      tone: StatusPillTone;
    }>,
    [
      authConfig,
      billingOverview,
      currentOrganization,
      driverCount,
      platformOverview,
      sessionSummary,
      trackingReadiness,
      vehicleCount,
    ],
  );

  const handleCreate = async () => {
    setError(null);
    setNotice(null);
    try {
      await createOrganizationMutation.mutateAsync({
        name,
        slug: slug || undefined,
        serviceTimezone: timezone || undefined,
      });
      setName('');
      setSlug('');
      setNotice('Organization created.');
    } catch (err: unknown) {
      setError(getErrorMessage(err, 'Failed to create organization.'));
    }
  };

  const handleSettingsSave = async () => {
    setError(null);
    setNotice(null);
    const onTheWayMinutesBefore = Number(notificationOnTheWayMinutesBefore);
    const varianceThresholdMeters = Number(completionVarianceThresholdMeters);
    if (
      !Number.isInteger(onTheWayMinutesBefore) ||
      onTheWayMinutesBefore < 5 ||
      onTheWayMinutesBefore > 180
    ) {
      setError('On-the-way timing must be a whole number from 5 to 180 minutes.');
      return;
    }
    if (
      !Number.isInteger(varianceThresholdMeters) ||
      varianceThresholdMeters < 25 ||
      varianceThresholdMeters > 2000
    ) {
      setError('Completion variance threshold must be a whole number from 25 to 2,000 meters.');
      return;
    }
    try {
      await updateSettingsMutation.mutateAsync({
        brandName,
        primaryColor,
        accentColor,
        supportEmail,
        supportPhone,
        trackingHeadline,
        trackingSubtitle,
        notificationEmailEnabled,
        notificationSmsEnabled: smsReady ? notificationSmsEnabled : false,
        notificationReplyToEmail,
        defaultNotificationChannel: smsReady ? defaultNotificationChannel : 'email',
        notificationScheduledEnabled,
        notificationOnTheWayEnabled,
        notificationOnTheWayMinutesBefore: onTheWayMinutesBefore,
        notificationOnTheWayRequirePreviousCompletion,
        notificationCompletionEnabled,
        notificationFailureEnabled,
        completionVarianceThresholdMeters: varianceThresholdMeters,
        auditRetentionDays: Number(auditRetentionDays),
        operationalRetentionDays: Number(operationalRetentionDays),
      });
      setNotice('Organization settings saved.');
    } catch (err: unknown) {
      setError(getErrorMessage(err, 'Failed to save organization settings.'));
    }
  };

  const handleInvite = async () => {
    setError(null);
    setNotice(null);
    setInviteFeedback(null);
    try {
      const record = await createInvitationMutation.mutateAsync({
        email: inviteEmail,
        role: inviteRole,
      });
      setInviteEmail('');
      setInviteRole('VIEWER');
      setInviteFeedback(invitationDeliveryFeedback(record));
    } catch {
      setInviteFeedback(invitationDeliveryFeedback(null));
    }
  };

  const handleCreateApiKey = async () => {
    setError(null);
    setNotice(null);
    try {
      const created = await createApiKeyMutation.mutateAsync({
        name: apiKeyName,
        scopes: apiKeyScopes
          .split(',')
          .map((scope) => scope.trim())
          .filter(Boolean),
      });
      setApiKeyName('');
      setLastApiKeySecret(created.secret);
      setNotice('API key created. Copy the secret now.');
    } catch (err: unknown) {
      setError(getErrorMessage(err, 'Failed to create API key.'));
    }
  };

  const handleCreateWebhook = async () => {
    setError(null);
    setNotice(null);
    try {
      const created = await createWebhookMutation.mutateAsync({
        name: webhookName,
        url: webhookUrl,
        subscribedEvents: webhookEvents
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean),
      });
      setWebhookName('');
      setWebhookUrl('');
      setLastWebhookSecret(created.signingSecret);
      setNotice('Webhook endpoint created. Copy the signing secret now.');
    } catch (err: unknown) {
      setError(getErrorMessage(err, 'Failed to create webhook endpoint.'));
    }
  };

  const sectionContent = (() => {
    switch (activeSection) {
      case 'overview':
        return (
          <Grid container spacing={2}>
            <Grid item xs={12} md={6}>
              <SurfacePanel variant="command" sx={{ height: '100%' }}>
                <Typography variant="h5" component="div">
                  Current organization
                </Typography>
                <Typography variant="body2" component="div" color="text.secondary" sx={{ mt: 1 }}>
                  {currentOrganization
                    ? `${currentOrganization.name} (${currentOrganization.slug})`
                    : 'No organization selected.'}
                </Typography>
                {currentOrganization?.membership ? (
                  <StatusPill
                    label={`${currentOrganization.membership.role} access`}
                    tone="accent"
                    sx={{ mt: 1.5 }}
                  />
                ) : null}
                <List disablePadding sx={{ mt: 1.5 }}>
                  <ListItem disableGutters sx={dividerItemSx}>
                    <ListItemText
                      primary="Timezone"
                      secondary={currentOrganization?.serviceTimezone || 'UTC'}
                    />
                  </ListItem>
                  <ListItem disableGutters sx={dividerItemSx}>
                    <ListItemText
                      primary="Support contact"
                      secondary={supportEmail || 'Support contact not set'}
                    />
                  </ListItem>
                  <ListItem disableGutters>
                    <ListItemText
                      primary="Tracking message"
                      secondary={trackingHeadline || 'Your delivery is in motion'}
                    />
                  </ListItem>
                </List>
              </SurfacePanel>
            </Grid>

            <Grid item xs={12} md={6}>
              <SurfacePanel variant="panel" sx={{ height: '100%' }}>
                <Typography variant="h5" component="div">
                  Create organization
                </Typography>
                <Stack spacing={1.5} sx={{ mt: 1.5 }}>
                  <TextField
                    label="Organization name"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                  />
                  <TextField label="Slug" value={slug} onChange={(event) => setSlug(event.target.value)} />
                  <TextField
                    label="Timezone"
                    value={timezone}
                    onChange={(event) => setTimezone(event.target.value)}
                  />
                  <Button
                    variant="contained"
                    onClick={handleCreate}
                    disabled={createOrganizationMutation.isPending || !name.trim()}
                  >
                    Create organization
                  </Button>
                </Stack>
              </SurfacePanel>
            </Grid>

            <Grid item xs={12} md={7}>
              <SurfacePanel variant="panel" sx={{ height: '100%' }}>
                <Typography variant="h5" component="div">
                  Operational readiness
                </Typography>
                <List disablePadding sx={{ mt: 1.5 }}>
                  <ListItem disableGutters sx={dividerItemSx}>
                    <ListItemText
                      primary="Drivers"
                      secondary={`${driverCount} active driver records available for routing and dispatch`}
                    />
                  </ListItem>
                  <ListItem disableGutters sx={dividerItemSx}>
                    <ListItemText
                      primary="Vehicles"
                      secondary={`${vehicleCount} fleet records available for assignment and tracking`}
                    />
                  </ListItem>
                  <ListItem disableGutters>
                    <ListItemText
                      primary="Telemetry"
                      secondary={
                        trackingReadiness
                          ? `${trackingReadiness.summary.vehiclesTracked} vehicles reporting • ${trackingReadiness.summary.activeVehicles} active now`
                          : 'Telemetry readiness unavailable'
                      }
                    />
                  </ListItem>
                </List>
                <Stack direction="row" spacing={1} sx={{ mt: 2 }} flexWrap="wrap">
                  <Button component={RouterLink} to="/drivers" variant="outlined">
                    Drivers
                  </Button>
                  <Button component={RouterLink} to="/vehicles" variant="outlined">
                    Vehicles
                  </Button>
                  <Button component={RouterLink} to="/tracking" variant="contained">
                    Open tracking
                  </Button>
                </Stack>
              </SurfacePanel>
            </Grid>

            <Grid item xs={12} md={5}>
              <SurfacePanel variant="panel" sx={{ height: '100%' }}>
                <Typography variant="h5" component="div">
                  Organization footprint
                </Typography>
                <List disablePadding sx={{ mt: 1.5 }}>
                  {organizations.map((organization) => (
                    <ListItem key={organization.id} disableGutters sx={dividerItemSx}>
                      <ListItemText
                        primary={organization.name}
                        secondary={`${organization.slug} • ${organization.membership?.role || 'member'}`}
                      />
                    </ListItem>
                  ))}
                  {organizations.length === 0 ? (
                    <ListItem disableGutters>
                      <ListItemText
                        primary="No organizations yet"
                        secondary="Create the first workspace to unlock settings, team management, and API access."
                      />
                    </ListItem>
                  ) : null}
                </List>
              </SurfacePanel>
            </Grid>
          </Grid>
        );

      case 'identity':
        return (
          <Stack spacing={2}>
            <SurfacePanel variant="command">
              <Typography variant="h5" component="div">
                Identity and access
              </Typography>
              <Typography variant="body2" component="div" color="text.secondary" sx={{ mt: 1 }}>
                WorkOS is the preferred managed identity path for staging and production. Local admin login remains a development-only escape hatch when explicitly enabled.
              </Typography>
              <Grid container spacing={1.5} sx={{ mt: 0.5 }}>
                <Grid item xs={12} md={4}>
                  <List disablePadding>
                    <ListItem disableGutters sx={dividerItemSx}>
                      <ListItemText
                        primary="Preferred provider"
                        secondary={authConfig?.preferredProvider || 'unknown'}
                      />
                    </ListItem>
                    <ListItem disableGutters sx={dividerItemSx}>
                      <ListItemText
                        primary="WorkOS configured"
                        secondary={authConfig?.configured ? 'Yes' : 'No'}
                      />
                    </ListItem>
                    <ListItem disableGutters sx={dividerItemSx}>
                      <ListItemText
                        primary="Local admin login"
                        secondary={authConfig?.localLoginAllowed ? 'Allowed' : 'Disabled'}
                      />
                    </ListItem>
                    <ListItem disableGutters>
                      <ListItemText primary="Session inventory" secondary={sessionSummary} />
                    </ListItem>
                  </List>
                </Grid>
                <Grid item xs={12} md={8}>
                  <Typography variant="body1" component="div">
                    {currentOrganization?.settings?.identity?.workosOrganizationId
                      ? 'WorkOS organization linked'
                      : 'WorkOS organization onboarding pending'}
                  </Typography>
                  <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
                    SSO and MFA policies are managed by Trovan in WorkOS. This page does not enable
                    or verify either policy. Contact Trovan support to request a policy change and
                    confirm it with a sign-in test before relying on it.
                  </Typography>
                </Grid>
              </Grid>
            </SurfacePanel>

            <SurfacePanel variant="panel" aria-label="Sessions and devices">
              <Stack
                direction={{ xs: 'column', md: 'row' }}
                alignItems={{ xs: 'flex-start', md: 'center' }}
                justifyContent="space-between"
                spacing={1}
              >
                <Typography variant="h5" component="div">
                  Sessions and devices
                </Typography>
                <StatusPill
                  label={sessionsUnavailable ? sessionSummary : sessions.length ? `${sessions.length} recorded` : 'No sessions'}
                  tone={sessionsUnavailable ? 'warning' : 'default'}
                />
              </Stack>
              {sessionsPreview ? (
                <Typography sx={{ mt: 1.5 }}>Session management requires a live backend. Preview does not contain real sessions.</Typography>
              ) : authSessionsQuery.isError ? (
                <Alert severity="error" sx={{ mt: 1.5 }} action={
                  <Button color="inherit" disabled={authSessionsQuery.isFetching} onClick={() => void authSessionsQuery.refetch()}>
                    Retry sessions
                  </Button>
                }>
                  Session list unavailable. Retry to review and revoke devices.
                </Alert>
              ) : authSessionsQuery.isPending ? (
                <Typography role="status" sx={{ mt: 1.5 }}>Loading sessions…</Typography>
              ) : null}
              <List disablePadding sx={{ mt: 1.5 }}>
                {!sessionsUnavailable && sessions.map((session) => (
                  <ListItem
                    key={session.id}
                    disableGutters
                    sx={dividerItemSx}
                    secondaryAction={
                      !session.current && !session.revokedAt ? (
                        <Button
                          size="small"
                          color="inherit"
                          disabled={revokeSessionMutation.isPending}
                          onClick={async () => {
                            setError(null);
                            try {
                              await revokeSessionMutation.mutateAsync(session.id);
                              setNotice('Session revoked.');
                            } catch (err: unknown) {
                              setError(getErrorMessage(err, 'Failed to revoke session.'));
                            }
                          }}
                        >
                          Revoke
                        </Button>
                      ) : undefined
                    }
                  >
                    <ListItemText
                      primary={`${session.authProvider}${session.current ? ' • current' : ''}${session.revokedAt ? ' • revoked' : ''}`}
                      secondary={`${session.userAgent || 'Unknown device'} • ${session.ipAddress || 'Unknown IP'} • ${session.lastSeenAt ? new Date(session.lastSeenAt).toLocaleString() : 'Never seen'}`}
                    />
                  </ListItem>
                ))}
                {!sessionsUnavailable && sessions.length === 0 ? (
                  <ListItem disableGutters>
                    <ListItemText
                      primary="No session records found"
                      secondary="Sign in through WorkOS or local admin to create session records."
                    />
                  </ListItem>
                ) : null}
              </List>
            </SurfacePanel>
          </Stack>
        );

      case 'brand':
        return (
          <Stack spacing={2}>
            <SurfacePanel variant="command">
              <Typography variant="h5" component="div">
                Brand and public tracking
              </Typography>
              <Grid container spacing={1.5} sx={{ mt: 0.5 }}>
                <Grid item xs={12} md={4}>
                  <TextField
                    fullWidth
                    label="Brand name"
                    value={brandName}
                    onChange={(event) => setBrandName(event.target.value)}
                  />
                </Grid>
                <Grid item xs={12} md={4}>
                  <TextField
                    fullWidth
                    label="Primary color"
                    value={primaryColor}
                    onChange={(event) => setPrimaryColor(event.target.value)}
                  />
                </Grid>
                <Grid item xs={12} md={4}>
                  <TextField
                    fullWidth
                    label="Accent color"
                    value={accentColor}
                    onChange={(event) => setAccentColor(event.target.value)}
                  />
                </Grid>
                <Grid item xs={12} md={6}>
                  <TextField
                    fullWidth
                    label="Support email"
                    value={supportEmail}
                    onChange={(event) => setSupportEmail(event.target.value)}
                  />
                </Grid>
                <Grid item xs={12} md={6}>
                  <TextField
                    fullWidth
                    label="Support phone"
                    value={supportPhone}
                    onChange={(event) => setSupportPhone(event.target.value)}
                  />
                </Grid>
                <Grid item xs={12} md={6}>
                  <TextField
                    fullWidth
                    label="Tracking headline"
                    value={trackingHeadline}
                    onChange={(event) => setTrackingHeadline(event.target.value)}
                  />
                </Grid>
                <Grid item xs={12} md={6}>
                  <TextField
                    fullWidth
                    label="Tracking subtitle"
                    value={trackingSubtitle}
                    onChange={(event) => setTrackingSubtitle(event.target.value)}
                  />
                </Grid>
              </Grid>
            </SurfacePanel>

            <Grid container spacing={2}>
              <Grid item xs={12} md={6}>
                <SurfacePanel variant="panel" sx={{ height: '100%' }}>
                  <Typography variant="h5" component="div">
                    Customer notifications
                  </Typography>
                  <Typography variant="body2" color="text.secondary" sx={{ mt: 0.75 }}>
                    Choose when customers hear from dispatch. Each one-time event is logged and
                    protected from duplicate sends.
                  </Typography>
                  <Stack spacing={1.25} sx={{ mt: 1.5 }}>
                    <FormControlLabel
                      control={
                        <Switch
                          checked={notificationEmailEnabled}
                          onChange={(event) => setNotificationEmailEnabled(event.target.checked)}
                        />
                      }
                      label="Email delivery"
                    />
                    <FormControlLabel
                      control={
                        <Switch
                          checked={notificationSmsEnabled}
                          onChange={(event) => setNotificationSmsEnabled(event.target.checked)}
                          disabled={!smsReady}
                        />
                      }
                      label="SMS delivery"
                    />
                    {!smsReady ? (
                      <Alert severity="info">
                        SMS is disabled for the assisted-pilot launch. Email events remain available
                        and auditable.
                      </Alert>
                    ) : null}
                    <TextField
                      fullWidth
                      label="Reply-to email"
                      value={notificationReplyToEmail}
                      onChange={(event) => setNotificationReplyToEmail(event.target.value)}
                    />
                    <TextField
                      select
                      fullWidth
                      label="Default channel"
                      value={defaultNotificationChannel}
                      onChange={(event) =>
                        setDefaultNotificationChannel(
                          event.target.value as 'email' | 'sms' | 'both',
                        )
                      }
                    >
                      <MenuItem value="email">Email</MenuItem>
                      <MenuItem value="sms" disabled={!smsReady}>SMS</MenuItem>
                      <MenuItem value="both" disabled={!smsReady}>Both</MenuItem>
                    </TextField>
                    <Typography variant="subtitle2" sx={{ pt: 0.75 }}>
                      Event timing
                    </Typography>
                    <FormControlLabel
                      control={
                        <Switch
                          checked={notificationScheduledEnabled}
                          onChange={(event) =>
                            setNotificationScheduledEnabled(event.target.checked)
                          }
                          data-testid="notification-scheduled-enabled"
                        />
                      }
                      label="Delivery scheduled"
                    />
                    <FormControlLabel
                      control={
                        <Switch
                          checked={notificationOnTheWayEnabled}
                          onChange={(event) =>
                            setNotificationOnTheWayEnabled(event.target.checked)
                          }
                          data-testid="notification-on-the-way-enabled"
                        />
                      }
                      label="Driver on the way"
                    />
                    <TextField
                      fullWidth
                      type="number"
                      label="Send on-the-way email this many minutes before ETA"
                      value={notificationOnTheWayMinutesBefore}
                      onChange={(event) =>
                        setNotificationOnTheWayMinutesBefore(event.target.value)
                      }
                      disabled={!notificationOnTheWayEnabled}
                      inputProps={{
                        min: 5,
                        max: 180,
                        step: 1,
                        'data-testid': 'notification-on-the-way-minutes',
                      }}
                      helperText="5–180 minutes before the planned arrival."
                    />
                    <FormControlLabel
                      control={
                        <Switch
                          checked={notificationOnTheWayRequirePreviousCompletion}
                          onChange={(event) =>
                            setNotificationOnTheWayRequirePreviousCompletion(event.target.checked)
                          }
                          disabled={!notificationOnTheWayEnabled}
                          data-testid="notification-require-previous-stop"
                        />
                      }
                      label="Wait for the previous stop to finish"
                    />
                    <FormControlLabel
                      control={
                        <Switch
                          checked={notificationCompletionEnabled}
                          onChange={(event) =>
                            setNotificationCompletionEnabled(event.target.checked)
                          }
                          data-testid="notification-completion-enabled"
                        />
                      }
                      label="Delivery completed"
                    />
                    <FormControlLabel
                      control={
                        <Switch
                          checked={notificationFailureEnabled}
                          onChange={(event) =>
                            setNotificationFailureEnabled(event.target.checked)
                          }
                          data-testid="notification-failure-enabled"
                        />
                      }
                      label="Delivery failed or needs attention"
                    />
                    <TextField
                      fullWidth
                      type="number"
                      label="Completion location review threshold (meters)"
                      value={completionVarianceThresholdMeters}
                      onChange={(event) =>
                        setCompletionVarianceThresholdMeters(event.target.value)
                      }
                      inputProps={{
                        min: 25,
                        max: 2000,
                        step: 25,
                        'data-testid': 'completion-variance-threshold',
                      }}
                      helperText="Open an exception when fresh vehicle telemetry is farther away."
                    />
                  </Stack>
                </SurfacePanel>
              </Grid>

              <Grid item xs={12} md={6}>
                <SurfacePanel variant="panel" sx={{ height: '100%' }}>
                  <Typography variant="h5" component="div">
                    Retention
                  </Typography>
                  <Stack spacing={1.25} sx={{ mt: 1.5 }}>
                    <TextField
                      fullWidth
                      label="Audit retention days"
                      type="number"
                      value={auditRetentionDays}
                      onChange={(event) => setAuditRetentionDays(event.target.value)}
                    />
                    <TextField
                      fullWidth
                      label="Operational retention days"
                      type="number"
                      value={operationalRetentionDays}
                      onChange={(event) => setOperationalRetentionDays(event.target.value)}
                    />
                    <Alert severity="info">
                      Retention settings apply to audit trails, operational records, and public tracking content.
                    </Alert>
                  </Stack>
                </SurfacePanel>
              </Grid>
            </Grid>

            <Stack direction={{ xs: 'column', md: 'row' }} spacing={1}>
              <Button
                variant="contained"
                onClick={handleSettingsSave}
                disabled={updateSettingsMutation.isPending}
              >
                Save settings
              </Button>
              <Button component={RouterLink} to="/driver" variant="outlined">
                Open driver workspace
              </Button>
            </Stack>
          </Stack>
        );

      case 'team':
        return (
          <Grid container spacing={2}>
            <Grid item xs={12} md={7}>
              <SurfacePanel variant="command" sx={{ height: '100%' }}>
                <Stack
                  direction={{ xs: 'column', md: 'row' }}
                  alignItems={{ xs: 'flex-start', md: 'center' }}
                  justifyContent="space-between"
                  spacing={1}
                >
                  <Typography variant="h5" component="div">
                    Team members
                  </Typography>
                  <StatusPill
                    label={organizationMembersQuery.isError ? 'Unavailable' : organizationMembersQuery.isLoading ? 'Loading…' : `${members.length} ${members.length === 1 ? 'member' : 'members'}`}
                    tone={organizationMembersQuery.isSuccess && members.length ? 'success' : 'warning'}
                  />
                </Stack>
                {organizationMembersQuery.isError && (
                  <Alert severity="warning" action={<Button color="inherit" onClick={() => void organizationMembersQuery.refetch()}>Retry members</Button>}>
                    Could not verify the team roster.
                  </Alert>
                )}
                <List disablePadding sx={{ mt: 1.5 }}>
                  {organizationMembersQuery.isSuccess && members.map((member) => (
                    <ListItem key={member.id} disableGutters sx={dividerItemSx}>
                      <ListItemText
                        primary={`${member.user?.displayName || member.user?.email || member.userId} • ${member.role}`}
                        secondary={`${member.user?.email || 'Unknown email'} • ${member.user?.authProvider || 'unknown'}${member.isDefault ? ' • default workspace' : ''}`}
                      />
                    </ListItem>
                  ))}
                  {organizationMembersQuery.isSuccess && members.length === 0 ? (
                    <ListItem disableGutters>
                      <ListItemText
                        primary="No organization members yet"
                        secondary="Invite dispatchers, viewers, or drivers to this workspace."
                      />
                    </ListItem>
                  ) : null}
                </List>
              </SurfacePanel>
            </Grid>

            <Grid item xs={12} md={5}>
              <Stack spacing={2}>
                <SurfacePanel variant="panel">
                  <Typography variant="h5" component="div">
                    Invite teammate
                  </Typography>
                  <Stack spacing={1.25} sx={{ mt: 1.5 }}>
                    {authConfig?.configured === false && <Typography variant="body2" color="text.secondary">
                      WorkOS is not configured. You can record a request here, but no invitation email will be sent.
                    </Typography>}
                    <TextField
                      label="Email"
                      value={inviteEmail}
                      onChange={(event) => setInviteEmail(event.target.value)}
                    />
                    <TextField
                      select
                      label="Role"
                      value={inviteRole}
                      onChange={(event) => setInviteRole(event.target.value)}
                    >
                      {roles.map((role) => (
                        <MenuItem key={role} value={role}>
                          {role}
                        </MenuItem>
                      ))}
                    </TextField>
                    <Button
                      variant="contained"
                      onClick={handleInvite}
                      disabled={!inviteEmail.trim() || createInvitationMutation.isPending}
                    >
                      {authConfig?.configured === false ? 'Record invitation' : 'Send invitation'}
                    </Button>
                    {inviteFeedback && <Alert severity={inviteFeedback.severity}>{inviteFeedback.message}</Alert>}
                  </Stack>
                </SurfacePanel>

                <SurfacePanel variant="panel">
                  <Typography variant="h5" component="div">
                    Invitation records
                  </Typography>
                  {organizationInvitationsQuery.isError && (
                    <Alert severity="warning" action={<Button color="inherit" onClick={() => void organizationInvitationsQuery.refetch()}>Retry invitations</Button>}>
                      Could not verify pending invitations.
                    </Alert>
                  )}
                  <List disablePadding sx={{ mt: 1.5 }}>
                    {organizationInvitationsQuery.isSuccess && invitations.map((invitation) => (
                      <ListItem
                        key={invitation.id}
                        disableGutters
                        sx={dividerItemSx}
                        secondaryAction={
                          invitation.status === 'PENDING' ? (
                            <Button
                              size="small"
                              onClick={async () => {
                                setError(null);
                                try {
                                  await revokeInvitationMutation.mutateAsync(invitation.id);
                                  setInviteFeedback(null);
                                  setNotice('Invitation record revoked in Trovan.');
                                } catch (err: unknown) {
                                  setError(getErrorMessage(err, 'Failed to revoke invitation.'));
                                }
                              }}
                            >
                              Revoke
                            </Button>
                          ) : undefined
                        }
                      >
                        <ListItemText
                          primary={`${invitation.email} • ${invitation.role}`}
                          secondary={invitationDeliveryFeedback(invitation).message}
                        />
                      </ListItem>
                    ))}
                    {organizationInvitationsQuery.isSuccess && invitations.length === 0 ? (
                      <ListItem disableGutters>
                        <ListItemText
                          primary="No invitations yet"
                          secondary="Invitation records are separate from delivery and team membership."
                        />
                      </ListItem>
                    ) : null}
                  </List>
                </SurfacePanel>
              </Stack>
            </Grid>
          </Grid>
        );

      case 'security':
        return (
          <Grid container spacing={2}>
            <Grid item xs={12} md={6}>
              <SurfacePanel variant="command" sx={{ height: '100%' }}>
                <Typography variant="h5" component="div">
                  Security posture
                </Typography>
                <List disablePadding sx={{ mt: 1.5 }}>
                  <ListItem disableGutters sx={dividerItemSx}>
                    <ListItemText
                      primary="Auth mode"
                      secondary={auditOverview?.controls.authMode || 'Unknown'}
                    />
                  </ListItem>
                  <ListItem disableGutters sx={dividerItemSx}>
                    <ListItemText
                      primary="Request IDs"
                      secondary={
                        auditOverview?.controls.requestIdsEnabled
                          ? 'Enabled on all backend responses'
                          : 'Unavailable'
                      }
                    />
                  </ListItem>
                  <ListItem disableGutters sx={dividerItemSx}>
                    <ListItemText
                      primary="Sensitive field redaction"
                      secondary={
                        auditOverview?.controls.sensitiveFieldRedaction
                          ? 'Passwords, tokens, emails, phones, and payment identifiers are redacted in request logs'
                          : 'Not configured'
                      }
                    />
                  </ListItem>
                  <ListItem disableGutters>
                    <ListItemText
                      primary="Audit retention"
                      secondary={`${auditOverview?.controls.auditRetentionDays ?? 0} days`}
                    />
                  </ListItem>
                </List>
              </SurfacePanel>
            </Grid>

            <Grid item xs={12} md={6}>
              <SurfacePanel variant="panel" sx={{ height: '100%' }}>
                <Typography variant="h5" component="div">
                  Recent audit activity
                </Typography>
                <List disablePadding sx={{ mt: 1.5 }}>
                  <ListItem disableGutters sx={dividerItemSx}>
                    <ListItemText
                      primary="Entries last 24h"
                      secondary={`${auditOverview?.counts.last24hEntries ?? 0} persisted audit events`}
                    />
                  </ListItem>
                  <ListItem disableGutters sx={dividerItemSx}>
                    <ListItemText
                      primary="Entries last 7d"
                      secondary={`${auditOverview?.counts.last7dEntries ?? 0} persisted audit events`}
                    />
                  </ListItem>
                  {(auditOverview?.recentEntries ?? []).slice(0, 4).map((entry) => (
                    <ListItem key={entry.id} disableGutters sx={dividerItemSx}>
                      <ListItemText
                        primary={entry.action}
                        secondary={`${entry.entityType} • ${entry.actorId} • ${new Date(entry.createdAt).toLocaleString()}`}
                      />
                    </ListItem>
                  ))}
                </List>
              </SurfacePanel>
            </Grid>
          </Grid>
        );

      case 'billing':
        return (
          <Stack spacing={2}>
            <SurfacePanel variant="command">
              <Typography variant="h5" component="div">
                Billing readiness
              </Typography>
              <Typography variant="body2" component="div" color="text.secondary" sx={{ mt: 1 }}>
                Trovan is using assisted-pilot billing. Public checkout and automated
                entitlements stay disabled until a later self-serve release.
              </Typography>
              <Grid container spacing={1.5} sx={{ mt: 0.5 }}>
                <Grid item xs={12} md={4}>
                  <List disablePadding>
                    <ListItem disableGutters sx={dividerItemSx}>
                      <ListItemText
                        primary="Stripe configured"
                        secondary={billingOverview?.stripeConfigured ? 'Yes' : 'No'}
                      />
                    </ListItem>
                    <ListItem disableGutters sx={dividerItemSx}>
                      <ListItemText
                        primary="Webhook ready"
                        secondary={billingOverview?.controls.webhookConfigured ? 'Yes' : 'No'}
                      />
                    </ListItem>
                    <ListItem disableGutters sx={dividerItemSx}>
                      <ListItemText
                        primary="Invoice automation"
                        secondary={
                          billingOverview?.controls.invoiceAutomationReady
                            ? 'Ready'
                            : 'Intentionally off'
                        }
                      />
                    </ListItem>
                    <ListItem disableGutters>
                      <ListItemText
                        primary="Billing contact"
                        secondary={billingOverview?.billingContactEmail || 'Unavailable'}
                      />
                    </ListItem>
                  </List>
                </Grid>
                <Grid item xs={12} md={8}>
                  <Grid container spacing={1.5}>
                    {(billingOverview?.plans ?? []).map((plan) => (
                      <Grid item xs={12} md={4} key={plan.plan}>
                        <SurfacePanel variant="subtle" sx={{ height: '100%' }}>
                          <Typography variant="h6" component="div">
                            {plan.label}
                          </Typography>
                          <Typography
                            variant="body2"
                            component="div"
                            color="text.secondary"
                            sx={{ mt: 0.75 }}
                          >
                            {plan.monthlyPriceUsd === null
                              ? 'Custom terms'
                              : `$${plan.monthlyPriceUsd}/${plan.billingCadence || 'month'}`}{' '}
                            •{' '}
                            {plan.dispatcherSeats === 999
                              ? 'Unlimited'
                              : plan.dispatcherSeats}{' '}
                            dispatcher seats
                          </Typography>
                          <Typography
                            variant="caption"
                            component="div"
                            color="text.secondary"
                            sx={{ mt: 0.5, fontWeight: 600 }}
                          >
                            {plan.salesAssisted
                              ? 'Reviewed onboarding • no public checkout'
                              : plan.selfServeEnabled
                                ? 'Self-service available'
                                : 'Sales-assisted'}
                          </Typography>
                          <List dense disablePadding sx={{ mt: 1 }}>
                            {plan.features.slice(0, 4).map((feature) => (
                              <ListItem key={feature} disableGutters>
                                <ListItemText primary={feature} />
                              </ListItem>
                            ))}
                          </List>
                        </SurfacePanel>
                      </Grid>
                    ))}
                  </Grid>
                </Grid>
              </Grid>
              {(billingOverview?.recommendations ?? []).length > 0 ? (
                <Alert
                  severity={
                    billingOverview?.controls.selfServeEnabled ? 'warning' : 'info'
                  }
                  sx={{ mt: 2 }}
                >
                  {(billingOverview?.recommendations ?? []).join(' ')}
                </Alert>
              ) : null}
            </SurfacePanel>
          </Stack>
        );

      case 'platform':
        return (
          <Stack spacing={2}>
            <Grid container spacing={2}>
              <Grid item xs={12} md={6}>
                <SurfacePanel variant="command" sx={{ height: '100%' }}>
                  <Typography variant="h5" component="div">
                    Customer communications
                  </Typography>
                  <List disablePadding sx={{ mt: 1.5 }}>
                    <ListItem disableGutters sx={dividerItemSx}>
                      <ListItemText
                        primary="Email provider"
                        secondary={notificationsOverview?.emailProvider || 'disabled'}
                      />
                    </ListItem>
                    <ListItem disableGutters sx={dividerItemSx}>
                      <ListItemText
                        primary="SMS provider"
                        secondary={notificationsOverview?.smsProvider || 'disabled'}
                      />
                    </ListItem>
                    <ListItem disableGutters sx={dividerItemSx}>
                      <ListItemText
                        primary="Sent last 24h"
                        secondary={`${notificationsOverview?.sentLast24Hours ?? 0} deliveries`}
                      />
                    </ListItem>
                    <ListItem disableGutters>
                      <ListItemText
                        primary="Failed last 24h"
                        secondary={`${notificationsOverview?.failedLast24Hours ?? 0} deliveries`}
                      />
                    </ListItem>
                    <ListItem disableGutters>
                      <ListItemText
                        primary="Unconfirmed last 24h"
                        secondary={`${notificationsOverview?.unconfirmedLast24Hours ?? 0} deliveries · review with provider; no automatic retry`}
                      />
                    </ListItem>
                  </List>
                  <Alert
                    severity={
                      notificationsOverview?.controls.emailReady ||
                      notificationsOverview?.controls.smsReady
                        ? 'success'
                        : 'warning'
                    }
                    sx={{ mt: 2 }}
                  >
                    {notificationsOverview?.controls.emailReady ||
                    notificationsOverview?.controls.smsReady
                      ? 'At least one outbound notification channel is configured.'
                      : 'Outbound email and SMS providers are still unconfigured, so customer comms will be logged but not delivered.'}
                  </Alert>
                </SurfacePanel>
              </Grid>

              <Grid item xs={12} md={6}>
                <SurfacePanel variant="panel" sx={{ height: '100%' }}>
                  <Typography variant="h5" component="div">
                    External API and webhooks
                  </Typography>
                  <List disablePadding sx={{ mt: 1.5 }}>
                    <ListItem disableGutters sx={dividerItemSx}>
                      <ListItemText
                        primary="Auth mode"
                        secondary={platformOverview?.authMode || 'unknown'}
                      />
                    </ListItem>
                    <ListItem disableGutters sx={dividerItemSx}>
                      <ListItemText
                        primary="Active API keys"
                        secondary={`${platformOverview?.apiKeysActive ?? 0}`}
                      />
                    </ListItem>
                    <ListItem disableGutters sx={dividerItemSx}>
                      <ListItemText
                        primary="Active webhook endpoints"
                        secondary={`${platformOverview?.webhooksActive ?? 0}`}
                      />
                    </ListItem>
                    <ListItem disableGutters>
                      <ListItemText
                        primary="Webhook deliveries last 24h"
                        secondary={`${platformOverview?.deliveriesLast24Hours ?? 0} delivered / ${platformOverview?.failuresLast24Hours ?? 0} failed`}
                      />
                    </ListItem>
                  </List>
                  <Alert
                    severity={platformOverview?.controls.signedWebhooksEnabled ? 'info' : 'warning'}
                    sx={{ mt: 2 }}
                  >
                    Signed outbound webhooks and scoped API-key authentication are active platform contracts, not placeholder copy.
                  </Alert>
                </SurfacePanel>
              </Grid>
            </Grid>

            <Grid container spacing={2}>
              <Grid item xs={12} md={5}>
                <SurfacePanel variant="panel" sx={{ height: '100%' }}>
                  <Typography variant="h5" component="div">
                    API keys
                  </Typography>
                  <Stack spacing={1.25} sx={{ mt: 1.5 }}>
                    <TextField
                      label="Key name"
                      value={apiKeyName}
                      onChange={(event) => setApiKeyName(event.target.value)}
                    />
                    <TextField
                      label="Scopes (comma separated)"
                      value={apiKeyScopes}
                      onChange={(event) => setApiKeyScopes(event.target.value)}
                    />
                    <Button
                      variant="contained"
                      onClick={handleCreateApiKey}
                      disabled={!apiKeyName.trim() || createApiKeyMutation.isPending}
                    >
                      Create API key
                    </Button>
                  </Stack>
                  <List disablePadding sx={{ mt: 2 }}>
                    {apiKeys.map((apiKey) => (
                      <ListItem
                        key={apiKey.id}
                        disableGutters
                        sx={dividerItemSx}
                        secondaryAction={
                          !apiKey.revokedAt ? (
                            <Button
                              size="small"
                              onClick={async () => {
                                setError(null);
                                try {
                                  await revokeApiKeyMutation.mutateAsync(apiKey.id);
                                  setNotice('API key revoked.');
                                } catch (err: unknown) {
                                  setError(getErrorMessage(err, 'Failed to revoke API key.'));
                                }
                              }}
                            >
                              Revoke
                            </Button>
                          ) : undefined
                        }
                      >
                        <ListItemText
                          primary={`${apiKey.name} • ${apiKey.prefix}`}
                          secondary={`${apiKey.scopes.join(', ') || 'No scopes'}${apiKey.revokedAt ? ' • revoked' : ''}`}
                        />
                      </ListItem>
                    ))}
                    {apiKeys.length === 0 ? (
                      <ListItem disableGutters>
                        <ListItemText
                          primary="No API keys yet"
                          secondary="Create scoped keys for ERP, warehouse, and customer integration flows."
                        />
                      </ListItem>
                    ) : null}
                  </List>
                </SurfacePanel>
              </Grid>

              <Grid item xs={12} md={7}>
                <SurfacePanel variant="panel">
                  <Typography variant="h5" component="div">
                    Webhook endpoints
                  </Typography>
                  <Stack spacing={1.25} sx={{ mt: 1.5 }}>
                    <TextField
                      label="Webhook name"
                      value={webhookName}
                      onChange={(event) => setWebhookName(event.target.value)}
                    />
                    <TextField
                      label="Webhook URL"
                      value={webhookUrl}
                      onChange={(event) => setWebhookUrl(event.target.value)}
                    />
                    <TextField
                      label="Subscribed events"
                      value={webhookEvents}
                      onChange={(event) => setWebhookEvents(event.target.value)}
                      helperText={`Examples: ${webhookEventOptions.slice(0, 4).join(', ')}`}
                    />
                    <Button
                      variant="contained"
                      onClick={handleCreateWebhook}
                      disabled={
                        !webhookName.trim() ||
                        !webhookUrl.trim() ||
                        createWebhookMutation.isPending
                      }
                    >
                      Create webhook
                    </Button>
                  </Stack>
                  <List disablePadding sx={{ mt: 2 }}>
                    {webhooks.map((webhook) => (
                      <ListItem
                        key={webhook.id}
                        disableGutters
                        sx={dividerItemSx}
                        secondaryAction={
                          <Stack direction="row" spacing={1}>
                            <Button
                              size="small"
                              onClick={async () => {
                                setError(null);
                                try {
                                  const result = await rotateWebhookSecretMutation.mutateAsync(
                                    webhook.id,
                                  );
                                  setLastWebhookSecret(result.signingSecret);
                                  setNotice('Webhook signing secret rotated.');
                                } catch (err: unknown) {
                                  setError(
                                    getErrorMessage(err, 'Failed to rotate webhook secret.'),
                                  );
                                }
                              }}
                            >
                              Rotate
                            </Button>
                            <Button
                              size="small"
                              onClick={async () => {
                                setError(null);
                                try {
                                  await updateWebhookMutation.mutateAsync({
                                    webhookId: webhook.id,
                                    payload: {
                                      status:
                                        webhook.status === 'ACTIVE' ? 'PAUSED' : 'ACTIVE',
                                    },
                                  });
                                  setNotice(
                                    `Webhook ${webhook.status === 'ACTIVE' ? 'paused' : 'resumed'}.`,
                                  );
                                } catch (err: unknown) {
                                  setError(getErrorMessage(err, 'Failed to update webhook.'));
                                }
                              }}
                            >
                              {webhook.status === 'ACTIVE' ? 'Pause' : 'Resume'}
                            </Button>
                          </Stack>
                        }
                      >
                        <ListItemText
                          primary={`${webhook.name} • ${webhook.status}`}
                          secondary={`${webhook.url} • ${webhook.subscribedEvents.join(', ') || '*'}${webhook.lastFailure ? ` • ${webhook.lastFailure}` : ''}`}
                        />
                      </ListItem>
                    ))}
                    {webhooks.length === 0 ? (
                      <ListItem disableGutters>
                        <ListItemText
                          primary="No webhook endpoints yet"
                          secondary="Create signed callbacks for partner updates and downstream status sync."
                        />
                      </ListItem>
                    ) : null}
                  </List>

                  <Typography variant="subtitle1" component="div" sx={{ mt: 2.5 }}>
                    Recent failed deliveries
                  </Typography>
                  <List disablePadding sx={{ mt: 1 }}>
                    {sortedFailedDeliveries.map((delivery) => (
                      <ListItem
                        key={delivery.id}
                        disableGutters
                        sx={dividerItemSx}
                        secondaryAction={
                          <Button
                            size="small"
                            onClick={async () => {
                              setError(null);
                              try {
                                const result = await replayWebhookDeliveryMutation.mutateAsync(delivery.id);
                                const feedback = webhookReplayFeedback(result);
                                setNotice(feedback.notice);
                                setError(feedback.error);
                              } catch (err: unknown) {
                                setError(
                                  getErrorMessage(err, 'Failed to replay webhook delivery.'),
                                );
                              }
                            }}
                          >
                            Replay
                          </Button>
                        }
                      >
                        <ListItemText
                          primary={`${delivery.eventType} • ${delivery.status}`}
                          secondary={`${delivery.failureReason || 'Unknown failure'} • attempts ${delivery.attempts}`}
                        />
                      </ListItem>
                    ))}
                    {sortedFailedDeliveries.length === 0 ? (
                      <ListItem disableGutters>
                        <ListItemText
                          primary="No failed deliveries"
                          secondary="Recent webhook failures will show up here with replay controls."
                        />
                      </ListItem>
                    ) : null}
                  </List>
                </SurfacePanel>
              </Grid>
            </Grid>
          </Stack>
        );

      case 'operations':
        return (
          <Grid container spacing={2}>
            <Grid item xs={12} md={6}>
              <SurfacePanel variant="command" sx={{ height: '100%' }}>
                <Typography variant="h5" component="div">
                  Roles
                </Typography>
                <List disablePadding sx={{ mt: 1.5 }}>
                  {roles.map((role) => (
                    <ListItem key={role} disableGutters sx={dividerItemSx}>
                      <ListItemText
                        primary={role}
                        secondary="Permission-enforced in backend routes and planner actions"
                      />
                    </ListItem>
                  ))}
                </List>
              </SurfacePanel>
            </Grid>

            <Grid item xs={12} md={6}>
              <SurfacePanel variant="panel" sx={{ height: '100%' }}>
                <Typography variant="h5" component="div">
                  Tracking setup
                </Typography>
                <List disablePadding sx={{ mt: 1.5 }}>
                  <ListItem disableGutters sx={dividerItemSx}>
                    <ListItemText
                      primary="1. Prepare drivers and vehicles"
                      secondary="Make sure every active driver has a vehicle assignment path before dispatch."
                    />
                  </ListItem>
                  <ListItem disableGutters sx={dividerItemSx}>
                    <ListItemText
                      primary="2. Send telemetry"
                      secondary="Driver GPS reports require the assigned vehicle ID and active route ID (metadata.routeRunId). Include metadata.accuracyMeters when available."
                    />
                  </ListItem>
                  <ListItem disableGutters>
                    <ListItemText
                      primary="3. Monitor execution"
                      secondary="Use Tracking for live signals and Dispatch for route-run status, stop progress, and exception handling."
                    />
                  </ListItem>
                </List>
              </SurfacePanel>
            </Grid>
          </Grid>
        );

      default:
        return null;
    }
  })();

  return (
    <Stack spacing={2.25}>
      <PageHeader
        title="Settings"
        subtitle="Manage your workspace, team access, notifications, and integrations."
        actions={
          <>
            <Button component={RouterLink} to="/tracking" variant="outlined">
              Open tracking
            </Button>
            <Button component={RouterLink} to="/driver" variant="contained">
              Driver workspace
            </Button>
          </>
        }
      />

      <details className="workspace-setup"><summary>Pilot setup checklist</summary><AssistedPilotChecklist /></details>

      {error ? <Alert severity="error">{error}</Alert> : null}
      {notice ? <Alert severity="success">{notice}</Alert> : null}
      {lastApiKeySecret ? (
        <Alert severity="warning">
          New API key secret: <strong>{lastApiKeySecret}</strong>
        </Alert>
      ) : null}
      {lastWebhookSecret ? (
        <Alert severity="warning">
          New webhook signing secret: <strong>{lastWebhookSecret}</strong>
        </Alert>
      ) : null}

      <Grid container spacing={1.5}>
        {summaryCards.map((card) => (
          <Grid item xs={12} sm={6} xl={3} key={card.label}>
            <SettingsSummaryCard
              label={card.label}
              value={card.value}
              note={card.note}
              status={card.status}
              tone={card.tone}
            />
          </Grid>
        ))}
      </Grid>

      <Grid container spacing={2}>
        <Grid item xs={12} lg={3}>
          <SurfacePanel
            variant="command"
            sx={{
              position: { lg: 'sticky' },
              top: { lg: 88 },
            }}
          >
            <Stack spacing={1.5}>
              <Box sx={{ display: { xs: 'none', lg: 'block' } }}>
                <Typography variant="h5" component="div" sx={{ mt: 0.5 }}>
                  Workspace settings
                </Typography>
              </Box>

              <Box
                component="nav"
                aria-label="Settings sections"
                sx={{
                  display: 'grid',
                  gridTemplateColumns: { xs: 'repeat(2, minmax(0, 1fr))', sm: 'repeat(3, minmax(0, 1fr))', lg: '1fr' },
                  gap: 0.85,
                }}
              >
                {settingsSections.map((section) => (
                  <SettingsSectionButton
                    key={section.id}
                    section={section}
                    active={section.id === activeSection}
                    onSelect={setActiveSection}
                  />
                ))}
              </Box>
            </Stack>
          </SurfacePanel>
        </Grid>

        <Grid item xs={12} lg={9}>
          <Stack spacing={2}>
            <SurfacePanel variant="panel" padding={1.75}>
              <Stack
                direction={{ xs: 'column', md: 'row' }}
                alignItems={{ xs: 'flex-start', md: 'center' }}
                justifyContent="space-between"
                spacing={1}
              >
                <Box>
                  <Typography variant="h4" component="h2">
                    {currentSection.label}
                  </Typography>
                  <Typography variant="body2" component="div" color="text.secondary" sx={{ mt: 0.75 }}>
                    {currentSection.description}
                  </Typography>
                </Box>
              </Stack>
            </SurfacePanel>

            {sectionContent}
          </Stack>
        </Grid>
      </Grid>
    </Stack>
  );
}
