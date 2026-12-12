import {
  type ElementType,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Link as RouterLink, useLocation } from '../../router';
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogTitle,
  Divider,
  Drawer,
  FormControlLabel,
  IconButton,
  List,
  ListItem,
  ListItemIcon,
  ListItemText,
  Menu,
  MenuItem,
  Stack,
  TextField,
  Typography,
} from '@mui/material';
import { alpha } from '@mui/material/styles';
import {
  ArrowForwardRounded as ArrowForwardRoundedIcon,
  ArticleRounded as ArticleRoundedIcon,
  CheckRounded as CheckRoundedIcon,
  CloseRounded as CloseRoundedIcon,
  CookieRounded as CookieRoundedIcon,
  GroupsRounded as GroupsRoundedIcon,
  KeyboardArrowDownRounded as KeyboardArrowDownRoundedIcon,
  LocalShippingRounded as LocalShippingRoundedIcon,
  RocketLaunchRounded as RocketLaunchRoundedIcon,
  SupportAgentRounded as SupportAgentRoundedIcon,
  MenuRounded as MenuRoundedIcon,
  WarehouseRounded as WarehouseRoundedIcon,
} from '@mui/icons-material';
import { trovanBrandAssets, trovanColors, trovanTypography } from '../../theme/designTokens';
import { assistedPilotPlanCatalog, implementationTroubleshooting } from '@shared/contracts';
import {
  type AuditInputs,
  type FleetSizeKey,
  type RequestModalDefaults,
  type RequestType,
  cookiePreferenceDefaults,
  downloadCards,
  fleetSizeOptions,
  footerGroups,
  getWorkflowByPath,
  legalPages,
  missionGoals,
  painOptions,
  pricingPlans,
  requestTypeOptions,
  resourceCards,
  securityControlCopy,
  securityControls,
  supportTopics,
  supportFaqs,
  workflowPages,
} from './publicSiteData';
import publicSeo from './publicSeo.json';
import './publicBuyer.css';
import { RouteStory } from './RouteStory';
import { productTour } from './productTour';

type RequestFormState = {
  name: string;
  workEmail: string;
  company: string;
  fleetSize: FleetSizeKey | '';
  exactFleetSize: string;
  requestType: RequestType;
  notes: string;
  website: string;
};

type CookiePreferences = typeof cookiePreferenceDefaults;
const individualInquiryTypes = new Set<RequestType>(['Privacy Rights Request', 'Careers', 'Support', 'Security review']);

const COOKIE_STORAGE_KEY = 'trovan-cookie-preferences';
const sectionWidth = 'min(1180px, calc(100% - 32px))';
const BOOK_DEMO_CTA = 'Book demo';
const ROUTE_AUDIT_CTA = 'Get a free route audit';
const PRODUCT_WALKTHROUGH_CTA = 'Watch a Demo';
const { source: PRODUCT_TOUR_VIDEO_SRC, poster: PRODUCT_TOUR_POSTER_SRC, captions: PRODUCT_TOUR_CAPTIONS_SRC } = productTour;
const PUBLIC_SITE_ORIGIN = 'https://trytrovan.com';
const SOCIAL_PREVIEW_URL = `${PUBLIC_SITE_ORIGIN}/marketing/product-routing.webp`;
const LEAD_SUBMISSION_TIMEOUT_MS = 10_000;

function normalizePathname(pathname: string) {
  if (pathname !== '/' && pathname.endsWith('/')) {
    return pathname.slice(0, -1);
  }
  return pathname;
}

function getPageSeo(pathname: string) {
  const catalogEntry = publicSeo[pathname as keyof typeof publicSeo];
  if (catalogEntry) return catalogEntry;

  const workflow = getWorkflowByPath(pathname);
  if (workflow) {
    return {
      title: `TryTrovan | ${workflow.navLabel} for route planning and dispatch`,
      description: workflow.body,
    };
  }

  const seo: Record<string, { title: string; description: string }> = {
    '/': {
      title: 'TryTrovan | Route planning, dispatch, driver app, tracking, and proof',
      description: 'Trovan helps delivery and distribution teams plan routes, dispatch live, guide drivers, update customers, and prove every stop.',
    },
    '/platform': {
      title: 'TryTrovan Platform | Route-day control from plan to proof',
      description: 'Explore the Trovan platform across planning, dispatch, driver app, customer tracking, and proof of delivery.',
    },
    '/demo': {
      title: 'TryTrovan Demo | Product walkthrough for a full route day',
      description: 'Watch and click through a Trovan route day from imported stops to dispatch, driver proof, customer tracking, and route summary.',
    },
    '/pricing': {
      title: 'TryTrovan Pricing | Route-day ROI and rollout packages',
      description: 'Estimate route-day savings and review Trovan Launch, Scale, and Enterprise rollout packages.',
    },
    '/testimonials': {
      title: 'TryTrovan Operator Scenarios | Route operations',
      description: 'Review realistic delivery, distribution, and support scenarios for route-day planning, dispatch, customer status, and proof.',
    },
    '/security': {
      title: 'TryTrovan Security | RBAC, audit logs, and route data controls',
      description: 'Review Trovan security posture for route operations, including RBAC, audit logs, request IDs, redaction, and vendor-review paths.',
    },
    '/accessibility': {
      title: 'TryTrovan Accessibility | Accessibility statement and support',
      description: 'Review Trovan accessibility practices, current WCAG 2.2 AA target, known limitations, and how to report a barrier.',
    },
    '/resources': {
      title: 'TryTrovan Resources | Route audit, buyer guide, and rollout tools',
      description: 'Use route audit, dispatch readiness, buyer guide, implementation, pricing ROI, security, and support resources.',
    },
    '/resources/downloads': {
      title: 'TryTrovan Downloads | Route audit and implementation checklists',
      description: 'Open route audit, dispatch readiness, implementation, ROI, policy, and workflow resources.',
    },
    '/support': {
      title: 'TryTrovan Support | Login, implementation, and security help',
      description: 'Request login help, implementation guidance, sales follow-up, or security review support.',
    },
    '/company': {
      title: 'TryTrovan Company | Route operations software',
      description: 'Learn why Trovan exists for delivery teams that need to plan the day, run the day, and prove every stop.',
    },
    '/mission': {
      title: 'TryTrovan Mission | Make route days easier to run and prove',
      description: 'Trovan exists to make route days easier to run and easier to prove for delivery and distribution teams.',
    },
    '/careers': {
      title: 'TryTrovan Careers | Route operations software roles',
      description: 'Open roles are coming soon. Send general interest for route operations, dispatch, mapping, and implementation experience.',
    },
    '/legal/privacy': {
      title: 'TryTrovan Privacy Policy | Route and delivery data',
      description: 'Review how Trovan describes route, driver, customer, proof, cookie, and rights-request data for public diligence.',
    },
    '/legal/terms': {
      title: 'TryTrovan Terms of Service | Route operations SaaS',
      description: 'Review public service usage boundaries for Trovan route planning, dispatch, tracking, proof, and support workflows.',
    },
    '/legal/cookies': {
      title: 'TryTrovan Cookie Policy | Cookie preferences',
      description: 'Review Trovan cookie categories and update preferences for essential, analytics, and marketing storage.',
    },
    '/legal/exercise-rights': {
      title: 'TryTrovan Privacy Rights Request | Data access and deletion',
      description: 'Request access, correction, deletion, export, or review of personal or operational information associated with Trovan.',
    },
  };

  return seo[pathname] ?? seo['/'];
}

function upsertMeta(selector: string, attribute: 'name' | 'property', key: string, content: string) {
  let meta = document.querySelector<HTMLMetaElement>(selector);
  if (!meta) {
    meta = document.createElement('meta');
    meta.setAttribute(attribute, key);
    document.head.appendChild(meta);
  }
  meta.setAttribute('content', content);
}

function upsertCanonicalLink(href: string) {
  let link = document.querySelector<HTMLLinkElement>('link[rel="canonical"]');
  if (!link) {
    link = document.createElement('link');
    link.rel = 'canonical';
    document.head.appendChild(link);
  }
  link.href = href;
}

function updatePublicSeoMetadata(pathname: string, title: string, description: string) {
  const canonicalUrl = new URL(pathname, PUBLIC_SITE_ORIGIN).toString();
  upsertMeta('meta[name="description"]', 'name', 'description', description);
  upsertMeta('meta[property="og:type"]', 'property', 'og:type', 'website');
  upsertMeta('meta[property="og:site_name"]', 'property', 'og:site_name', 'Trovan');
  upsertMeta('meta[property="og:title"]', 'property', 'og:title', title);
  upsertMeta('meta[property="og:description"]', 'property', 'og:description', description);
  upsertMeta('meta[property="og:url"]', 'property', 'og:url', canonicalUrl);
  upsertMeta('meta[property="og:image"]', 'property', 'og:image', SOCIAL_PREVIEW_URL);
  upsertMeta('meta[name="twitter:card"]', 'name', 'twitter:card', 'summary_large_image');
  upsertMeta('meta[name="twitter:title"]', 'name', 'twitter:title', title);
  upsertMeta('meta[name="twitter:description"]', 'name', 'twitter:description', description);
  upsertMeta('meta[name="twitter:image"]', 'name', 'twitter:image', SOCIAL_PREVIEW_URL);
  upsertCanonicalLink(canonicalUrl);
}

function productWebpStem(imageSrc: string) {
  if (!imageSrc.startsWith('/marketing/product-') || !imageSrc.endsWith('.png')) {
    return undefined;
  }
  return imageSrc.slice(0, -4);
}

function buildAuditNotes(inputs: AuditInputs) {
  const painLabel = painOptions.find((option) => option.key === inputs.pain)?.label ?? 'Planning time';
  return `Audit snapshot: ${inputs.fleetSize} vehicles, ${inputs.dailyStops} daily stops, focus on ${painLabel.toLowerCase()}.`;
}

function buildRequestMailtoHref(form: RequestFormState, intakeEmail: string) {
  const lines = [
    `Name: ${form.name}`,
    `Work email: ${form.workEmail}`,
    `Company: ${form.company}`,
    form.fleetSize ? `Fleet size: ${form.fleetSize}` : '',
    form.exactFleetSize ? `Exact fleet size: ${form.exactFleetSize}` : '',
    `Request type: ${form.requestType}`,
    form.notes ? `Notes: ${form.notes}` : '',
  ].filter(Boolean);

  const subject = encodeURIComponent(`Trovan ${form.requestType} request from ${form.company || form.name || 'operator'}`);
  const body = encodeURIComponent(lines.join('\n'));

  return `mailto:${intakeEmail}?subject=${subject}&body=${body}`;
}

const usesPublicLeadWorker = import.meta.env.PROD && import.meta.env.VITE_MOCK_PREVIEW !== 'true';

function getLeadIntakeUrl() {
  // Keep the website intake independent of the application API in hosted builds.
  if (usesPublicLeadWorker) return '/api/marketing-leads';

  const webhookUrl = import.meta.env.VITE_LEAD_INTAKE_WEBHOOK_URL?.trim();
  if (webhookUrl) return webhookUrl;

  const apiUrl = (import.meta.env.VITE_REST_API_URL || import.meta.env.VITE_API_URL)?.trim();
  if (!apiUrl) return '';
  return `${apiUrl.replace(/\/+$/, '').replace(/\/api$/, '')}/api/marketing-leads`;
}

function readCookiePreferences(): CookiePreferences {
  try {
    const raw = window.localStorage.getItem(COOKIE_STORAGE_KEY);
    if (!raw) return cookiePreferenceDefaults;
    const parsed = JSON.parse(raw) as Partial<CookiePreferences>;
    return {
      essential: true,
      analytics: parsed.analytics === true,
      marketing: parsed.marketing === true,
    };
  } catch {
    return cookiePreferenceDefaults;
  }
}

function saveCookiePreferences(preferences: CookiePreferences) {
  window.localStorage.setItem(
    COOKIE_STORAGE_KEY,
    JSON.stringify({ ...preferences, essential: true }),
  );
}

function RequestModal({
  open,
  defaults,
  onClose,
}: {
  open: boolean;
  defaults: RequestModalDefaults;
  onClose: () => void;
}) {
  const [submitted, setSubmitted] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const pendingRequest = useRef<AbortController | null>(null);
  const requestKeys = useRef(new Map<string, string>());
  const [form, setForm] = useState<RequestFormState>({
    name: '',
    workEmail: '',
    company: '',
    fleetSize: defaults.fleetSize ?? '',
    exactFleetSize: '',
    requestType: defaults.requestType,
    notes: defaults.notes ?? '',
    website: '',
  });
  const intakeEmail = import.meta.env.VITE_LEAD_INTAKE_EMAIL || 'sales@trytrovan.com';
  const intakeWebhookUrl = getLeadIntakeUrl();
  const isPreviewCapture = import.meta.env.DEV || import.meta.env.VITE_MOCK_PREVIEW === 'true';
  const mailtoHref = useMemo(() => buildRequestMailtoHref(form, intakeEmail), [form, intakeEmail]);
  const directEmailHref = `mailto:${intakeEmail}?subject=${encodeURIComponent(`Trovan: ${form.requestType}`)}`;
  const personalInquiry = individualInquiryTypes.has(form.requestType);

  useEffect(() => {
    if (!open) return;
    setSubmitted(false);
    setSubmitting(false);
    setSubmitError('');
    requestKeys.current.clear();
    setForm({
      name: '',
      workEmail: '',
      company: '',
      fleetSize: defaults.fleetSize ?? '',
      exactFleetSize: '',
      requestType: defaults.requestType,
      notes: defaults.notes ?? '',
      website: '',
    });
    return () => {
      pendingRequest.current?.abort();
      pendingRequest.current = null;
      requestKeys.current.clear();
    };
  }, [defaults, open]);

  const updateForm = <K extends keyof RequestFormState>(key: K, value: RequestFormState[K]) => {
    setForm((current) => ({ ...current, [key]: value }));
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pendingRequest.current) return;
    setSubmitError('');

    if (!intakeWebhookUrl) {
      setSubmitError(
        'Online request delivery is temporarily unavailable. Use the email option below so Trovan can follow up.',
      );
      return;
    }

    const controller = new AbortController();
    pendingRequest.current = controller;
    try {
      setSubmitting(true);
      const body = JSON.stringify({
        source: 'trytrovan.com',
        pagePath: window.location.pathname,
        ...form,
        exactFleetSize: form.exactFleetSize ? Number(form.exactFleetSize) : undefined,
      });
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (usesPublicLeadWorker) {
        let key = requestKeys.current.get(body);
        if (!key) {
          key = window.crypto.randomUUID();
          requestKeys.current.set(body, key);
        }
        headers['Idempotency-Key'] = key;
      }
      const timeout = window.setTimeout(() => controller.abort(), LEAD_SUBMISSION_TIMEOUT_MS);
      await fetch(intakeWebhookUrl, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body,
      }).then(async (response) => {
        if (response.status === 429) {
          if (pendingRequest.current === controller) {
            setSubmitError('Too many requests. Wait a minute, then try again with the same details.');
          }
          return false;
        }
        if (!response.ok) throw new Error(`Request failed with status ${response.status}`);
        const receipt = await response.json();
        const hasWorkerReceipt = typeof receipt?.id === 'string' && Boolean(receipt.id.trim());
        const hasLocalApiReceipt = !usesPublicLeadWorker &&
          (receipt?.accepted === true || receipt?.data?.accepted === true);
        if (!hasWorkerReceipt && !hasLocalApiReceipt) throw new Error('Missing intake receipt');
        return true;
      }).then((accepted) => {
        if (!accepted || pendingRequest.current !== controller) return;
        requestKeys.current.clear();
        setSubmitted(true);
      }).finally(() => window.clearTimeout(timeout));
    } catch {
      if (pendingRequest.current === controller) {
        setSubmitError('We could not confirm whether your request arrived. Try again with the same details, or use the email option below. Changing the details starts a separate request.');
      }
    } finally {
      if (pendingRequest.current === controller) {
        pendingRequest.current = null;
        setSubmitting(false);
      }
    }
  };

  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth="sm" aria-labelledby="trovan-request-title" PaperProps={{ sx: { m: { xs: 1.5, sm: 4 }, width: { xs: 'calc(100% - 24px)', sm: 'calc(100% - 64px)' }, maxHeight: { xs: 'calc(100% - 24px)', sm: 'calc(100% - 64px)' } } }}>
      <DialogTitle id="trovan-request-title" sx={{ pr: 7, fontSize: { xs: '1.5rem', sm: '1.75rem' }, lineHeight: 1.2, letterSpacing: '-0.025em' }}>
        Talk to Trovan
        <IconButton aria-label="Close request form" onClick={onClose} sx={{ position: 'absolute', right: 8, top: 7, width: 44, height: 44 }}>
          <CloseRoundedIcon />
        </IconButton>
      </DialogTitle>
      <DialogContent sx={{ pt: 1, pb: 3, '& a:not(.MuiButton-root)': { color: 'text.primary', fontWeight: 600, textDecoration: 'underline', textUnderlineOffset: '0.18em' } }}>
        {submitted ? (
          <Stack spacing={2} sx={{ my: 1 }}>
            <Alert
              severity="success"
              data-testid="request-success"
              tabIndex={-1}
              ref={(node: HTMLDivElement | null) => { node?.focus(); }}
            >
              Your request was received. The Trovan team will follow up by email.
            </Alert>
          </Stack>
        ) : (
          <Stack component="form" spacing={2} onSubmit={handleSubmit}>
            <Typography color="text.secondary">
              Choose the team you need. Keep customer records, route data, tracking links, and passwords out of your message.
            </Typography>
            <TextField label="Request type" select required fullWidth value={form.requestType} onChange={(event) => {
              const requestType = event.target.value as RequestType;
              setForm((current) => ({ ...current, requestType, exactFleetSize: individualInquiryTypes.has(requestType) ? '' : current.exactFleetSize }));
            }}>
              {requestTypeOptions.map((option) => (
                <MenuItem key={option} value={option}>{option}</MenuItem>
              ))}
            </TextField>
            {personalInquiry && (
              <Typography variant="body2">
                No fleet? Email <a href={directEmailHref}>{intakeEmail}</a> directly. Use the form below if you’re contacting us for a company.
              </Typography>
            )}
            {isPreviewCapture && !intakeWebhookUrl ? (
              <Alert severity="info">
                Preview intake is not connected to the lead API or CRM. Configure VITE_REST_API_URL or a dedicated VITE_LEAD_INTAKE_WEBHOOK_URL before production automation.
              </Alert>
            ) : null}
            <TextField label="Name" autoComplete="name" inputProps={{ minLength: 2, maxLength: 120 }} required fullWidth value={form.name} onChange={(event) => updateForm('name', event.target.value)} />
            <TextField label="Work email" autoComplete="email" type="email" inputProps={{ maxLength: 254 }} required fullWidth value={form.workEmail} onChange={(event) => updateForm('workEmail', event.target.value)} />
            <TextField label="Company" autoComplete="organization" inputProps={{ minLength: 2, maxLength: 160 }} required fullWidth value={form.company} onChange={(event) => updateForm('company', event.target.value)} />
            <TextField label="Fleet size" select required fullWidth value={form.fleetSize} onChange={(event) => updateForm('fleetSize', event.target.value as FleetSizeKey)}>
              {fleetSizeOptions.map((option) => (
                <MenuItem key={option.label} value={option.label}>{option.label}</MenuItem>
              ))}
            </TextField>
            {!personalInquiry && (
              <Typography variant="body2">
                Fleet size not listed? Email <a href={directEmailHref}>{intakeEmail}</a>.
              </Typography>
            )}
            {!personalInquiry && <TextField
              label="Exact fleet size (optional)"
              type="number"
              fullWidth
              value={form.exactFleetSize}
              onChange={(event) => updateForm('exactFleetSize', event.target.value)}
              inputProps={{ min: 1, max: 100000, step: 1 }}
            />}
            <TextField
              label="Optional notes"
              multiline
              minRows={3}
              inputProps={{ maxLength: 2000 }}
              fullWidth
              value={form.notes}
              onChange={(event) => updateForm('notes', event.target.value)}
              placeholder="What would you like help with?"
            />
            <TextField
              label="Website"
              value={form.website}
              onChange={(event) => updateForm('website', event.target.value)}
              autoComplete="off"
              inputProps={{ tabIndex: -1 }}
              sx={{ position: 'absolute', left: '-10000px', width: 1, height: 1, overflow: 'hidden' }}
              aria-hidden="true"
            />
            {submitError ? (
              <Alert severity="error">
                {submitError}
                <Button component="a" href={mailtoHref} sx={{ ml: 1 }}>
                  Email instead
                </Button>
              </Alert>
            ) : null}
            <Button type="submit" variant="contained" size="large" disabled={submitting}>
              {submitting ? 'Sending...' : 'Send request'}
            </Button>
          </Stack>
        )}
      </DialogContent>
    </Dialog>
  );
}

function CookiePreferencesModal({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  const [preferences, setPreferences] = useState<CookiePreferences>(cookiePreferenceDefaults);

  useEffect(() => {
    if (open) {
      setPreferences(readCookiePreferences());
    }
  }, [open]);

  const togglePreference = (key: keyof CookiePreferences) => {
    if (key === 'essential') return;
    setPreferences((current) => ({ ...current, [key]: !current[key] }));
  };

  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth="sm">
      <DialogTitle sx={{ pr: 6 }}>
        Cookie preferences
        <IconButton aria-label="Close cookie preferences" onClick={onClose} sx={{ position: 'absolute', right: 12, top: 12 }}>
          <CloseRoundedIcon />
        </IconButton>
      </DialogTitle>
      <DialogContent sx={{ pt: 1, pb: 3 }}>
        <Stack spacing={2}>
          <Typography color="text.secondary">
            Essential browser storage supports auth, preview state, and saved preferences. Analytics and marketing preferences stay off until those tools are configured.
          </Typography>
          <FormControlLabel
            control={<Checkbox checked disabled />}
            label="Essential cookies and storage"
          />
          <FormControlLabel
            control={<Checkbox checked={preferences.analytics} onChange={() => togglePreference('analytics')} />}
            label="Analytics cookies"
          />
          <FormControlLabel
            control={<Checkbox checked={preferences.marketing} onChange={() => togglePreference('marketing')} />}
            label="Marketing cookies"
          />
          <Button
            variant="contained"
            onClick={() => {
              saveCookiePreferences(preferences);
              onClose();
            }}
          >
            Save preferences
          </Button>
        </Stack>
      </DialogContent>
    </Dialog>
  );
}

function BrandLockup({ width = 194 }: { width?: number }) {
  const height = Math.round((width * 261) / 1000);
  // Preserve the approved live treatment of the original artwork.
  const backgroundMask = 'url("/brand/assets/trovan-logo-background-mask.svg")';
  return (
    <Box
      component="img"
      src={trovanBrandAssets.primaryLockupCrop}
      alt="Trovan — Intelligent routes. Delivered."
      width={width}
      height={height}
      sx={{
        width,
        height,
        display: 'block',
        objectFit: 'contain',
        objectPosition: 'left center',
        filter: 'none',
        WebkitMaskImage: backgroundMask,
        maskImage: backgroundMask,
        maskSize: '100% 100%',
        maskRepeat: 'no-repeat',
        maskMode: 'alpha',
      }}
    />
  );
}

const solutionMenuItems = [
  {
    label: 'Delivery operations',
    href: '/platform/plan',
    body: 'Plan, adjust, and prove daily local delivery without spreadsheets, texts, and manual follow-up.',
    icon: LocalShippingRoundedIcon,
  },
  {
    label: 'Distribution teams',
    href: '/platform/dispatch',
    body: 'Coordinate recurring routes, depots, territories, driver workload, and delivery proof cycles.',
    icon: WarehouseRoundedIcon,
  },
  {
    label: 'Fleet managers',
    href: '/platform/track',
    body: 'Review capacity, route progress, utilization, exceptions, and proof without waiting for end-of-day reports.',
    icon: GroupsRoundedIcon,
  },
  {
    label: 'Rollout & onboarding',
    href: '/support',
    body: 'Start with a route audit, pilot one route day, train teams, then expand with route KPIs.',
    icon: RocketLaunchRoundedIcon,
  },
];

const resourceMegaMenuItems = [
  {
    label: 'Product walkthrough',
    href: '/demo',
    body: 'Watch the route-day walkthrough and click through the guided product tour when you need detail.',
    icon: ArrowForwardRoundedIcon,
  },
  {
    label: 'Route audit checklist',
    href: '/resources/downloads',
    body: 'Discuss where miles, missed windows or manual handoffs add work to your route day.',
    icon: ArticleRoundedIcon,
  },
  {
    label: 'Buyer guide',
    href: '/resources',
    body: 'Evaluate route planning software by planning quality, live dispatch, driver proof, and customer visibility.',
    icon: GroupsRoundedIcon,
  },
  {
    label: 'Support',
    href: '/support',
    body: 'Get login help, implementation help, sales follow-up, or a security review path.',
    icon: SupportAgentRoundedIcon,
  },
];

function MegaMenuCard({
  href,
  title,
  body,
  icon: Icon,
  onClick,
}: {
  href: string;
  title: string;
  body: string;
  icon: ElementType;
  onClick: () => void;
}) {
  return (
    <Box
      component={RouterLink}
      to={href}
      role="menuitem"
      onClick={onClick}
      sx={{
        display: 'grid',
        gridTemplateColumns: '34px 1fr',
        gap: 1.2,
        p: 1.5,
        borderRadius: 1.2,
        color: trovanColors.black[950],
        textDecoration: 'none',
        border: `1px solid ${alpha(trovanColors.black[900], 0.08)}`,
        bgcolor: '#FFFFFF',
        transition: 'transform 180ms ease, border-color 180ms ease, box-shadow 180ms ease',
        '&:hover': {
          transform: 'translateY(-2px)',
          borderColor: alpha(trovanColors.copper[500], 0.45),
          boxShadow: '0 14px 34px rgba(31,26,23,0.09)',
        },
        '&:focus-visible': {
          outline: `3px solid ${alpha(trovanColors.copper[500], 0.32)}`,
          outlineOffset: 2,
        },
      }}
    >
      <Box
        sx={{
          width: 34,
          height: 34,
          borderRadius: 1,
          display: 'grid',
          placeItems: 'center',
          bgcolor: alpha(trovanColors.copper[50], 0.9),
          color: trovanColors.copper[700],
        }}
      >
        <Icon fontSize="small" />
      </Box>
      <Box>
        <Typography sx={{ fontWeight: 900, lineHeight: 1.2 }}>{title}</Typography>
        <Typography sx={{ mt: 0.5, color: alpha(trovanColors.black[900], 0.66), fontSize: 13.5, lineHeight: 1.38 }}>
          {body}
        </Typography>
      </Box>
    </Box>
  );
}

function PublicHeader({ onOpenRequest }: { onOpenRequest: (requestType: RequestType) => void }) {
  const [productAnchor, setProductAnchor] = useState<HTMLElement | null>(null);
  const [solutionsAnchor, setSolutionsAnchor] = useState<HTMLElement | null>(null);
  const [resourcesAnchor, setResourcesAnchor] = useState<HTMLElement | null>(null);
  const [companyAnchor, setCompanyAnchor] = useState<HTMLElement | null>(null);
  const [mobileOpen, setMobileOpen] = useState(false);
  const closeMenus = () => {
    setProductAnchor(null);
    setSolutionsAnchor(null);
    setResourcesAnchor(null);
    setCompanyAnchor(null);
    setMobileOpen(false);
  };

  const primaryLinks = [
    { label: 'Pricing', href: '/pricing' },
    { label: 'Demo', href: '/demo' },
    { label: 'Security', href: '/security' },
  ];
  const companyLinks = [
    { label: 'About', href: '/company' },
    { label: 'Mission', href: '/mission' },
    { label: 'Careers', href: '/careers' },
  ];
  const mobileSections = [
    {
      title: 'Route overview',
      links: [{ label: 'Platform overview', href: '/platform' }, ...workflowPages.map((item) => ({ label: item.navLabel, href: item.path }))],
    },
    {
      title: 'Who it is for',
      links: solutionMenuItems.map((item) => ({ label: item.label, href: item.href })),
    },
    {
      title: 'Go deeper',
      links: [...primaryLinks, ...resourceMegaMenuItems.map((item) => ({ label: item.label, href: item.href }))],
    },
    {
      title: 'Company',
      links: companyLinks,
    },
  ];

  return (
    <Box
      component="header"
      sx={{
        position: 'sticky',
        top: 0,
        zIndex: 30,
        borderBottom: `1px solid ${alpha('#FFF8ED', 0.1)}`,
        bgcolor: alpha(trovanColors.black[950], 0.88),
        backdropFilter: 'blur(18px)',
      }}
    >
      <Box sx={{ width: sectionWidth, mx: 'auto', minHeight: 68, display: 'flex', alignItems: 'center', gap: 1.2 }}>
        <Box component={RouterLink} to="/" aria-label="Trovan home" sx={{ display: 'flex', alignItems: 'center', mr: 'auto', textDecoration: 'none' }}>
          <BrandLockup />
        </Box>

        <Stack component="nav" direction="row" spacing={0.5} sx={{ display: { xs: 'none', lg: 'flex' } }} aria-label="Main navigation">
          <Button color="inherit" endIcon={<KeyboardArrowDownRoundedIcon />} aria-haspopup="menu" aria-expanded={Boolean(productAnchor)} onClick={(event) => setProductAnchor(event.currentTarget)} sx={{ color: alpha('#FFF8ED', 0.82) }}>
            Product
          </Button>
          <Button color="inherit" endIcon={<KeyboardArrowDownRoundedIcon />} aria-haspopup="menu" aria-expanded={Boolean(solutionsAnchor)} onClick={(event) => setSolutionsAnchor(event.currentTarget)} sx={{ color: alpha('#FFF8ED', 0.82) }}>
            Solutions
          </Button>
          {primaryLinks.map((item) => (
            <Button key={item.href} component={RouterLink} to={item.href} color="inherit" sx={{ color: alpha('#FFF8ED', 0.82) }}>
              {item.label}
            </Button>
          ))}
          <Button color="inherit" endIcon={<KeyboardArrowDownRoundedIcon />} aria-haspopup="menu" aria-expanded={Boolean(resourcesAnchor)} onClick={(event) => setResourcesAnchor(event.currentTarget)} sx={{ color: alpha('#FFF8ED', 0.82) }}>
            Resources
          </Button>
          <Button color="inherit" endIcon={<KeyboardArrowDownRoundedIcon />} aria-haspopup="menu" aria-expanded={Boolean(companyAnchor)} onClick={(event) => setCompanyAnchor(event.currentTarget)} sx={{ color: alpha('#FFF8ED', 0.82) }}>
            Company
          </Button>
        </Stack>

        <Button
          variant="contained"
          onClick={() => onOpenRequest('Book demo')}
          sx={{ display: { xs: 'none', sm: 'inline-flex' } }}
        >
          {BOOK_DEMO_CTA}
        </Button>
        <Button component="a" href="/login" variant="outlined">
          Sign in
        </Button>
        <IconButton aria-label="Open navigation" aria-expanded={mobileOpen} onClick={() => setMobileOpen(true)} sx={{ display: { xs: 'inline-flex', lg: 'none' }, color: '#FFF8ED' }}>
          <MenuRoundedIcon />
        </IconButton>
      </Box>

      <Menu
        anchorEl={productAnchor}
        open={Boolean(productAnchor)}
        onClose={closeMenus}
        MenuListProps={{ sx: { p: 0 } }}
        PaperProps={{ sx: { mt: 1, width: 760, maxWidth: 'calc(100vw - 32px)', borderRadius: 2, overflow: 'hidden' } }}
      >
        <Box sx={{ p: 2.4, bgcolor: trovanColors.stone[0], color: trovanColors.black[950] }}>
          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2} justifyContent="space-between" sx={{ mb: 2 }}>
            <Box>
              <Typography component="h2" sx={{ color: trovanColors.black[950], fontFamily: trovanTypography.brandFontFamily, fontSize: 28, lineHeight: 1 }}>
                Route day workflows
              </Typography>
              <Typography sx={{ mt: 0.8, color: alpha(trovanColors.black[900], 0.66), maxWidth: 510 }}>
                Plan, dispatch, driver execution, tracking, and proof stay connected across the whole route day.
              </Typography>
            </Box>
            <Button component={RouterLink} to="/platform" onClick={closeMenus} variant="outlined" endIcon={<ArrowForwardRoundedIcon />} sx={{ alignSelf: { xs: 'flex-start', sm: 'center' }, color: trovanColors.copper[700], borderColor: alpha(trovanColors.copper[600], 0.44) }}>
              Platform overview
            </Button>
          </Stack>
          <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' }, gap: 1.2 }}>
            {workflowPages.map((item) => (
              <MegaMenuCard key={item.path} href={item.path} title={item.navLabel} body={item.outcome} icon={item.icon} onClick={closeMenus} />
            ))}
          </Box>
        </Box>
      </Menu>
      <Menu
        anchorEl={solutionsAnchor}
        open={Boolean(solutionsAnchor)}
        onClose={closeMenus}
        MenuListProps={{ sx: { p: 0 } }}
        PaperProps={{ sx: { mt: 1, width: 720, maxWidth: 'calc(100vw - 32px)', borderRadius: 2, overflow: 'hidden' } }}
      >
        <Box sx={{ p: 2.4, bgcolor: trovanColors.stone[0], color: trovanColors.black[950] }}>
          <Typography component="h2" sx={{ color: trovanColors.black[950], fontFamily: trovanTypography.brandFontFamily, fontSize: 28, lineHeight: 1 }}>
            Built for route-heavy operators
          </Typography>
          <Typography sx={{ mt: 0.8, color: alpha(trovanColors.black[900], 0.66), maxWidth: 540 }}>
            Find the workflow that fits your delivery, distribution or fleet team.
          </Typography>
          <Box sx={{ mt: 2, display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' }, gap: 1.2 }}>
            {solutionMenuItems.map((item) => (
              <MegaMenuCard key={item.href} href={item.href} title={item.label} body={item.body} icon={item.icon} onClick={closeMenus} />
            ))}
          </Box>
        </Box>
      </Menu>
      <Menu
        anchorEl={resourcesAnchor}
        open={Boolean(resourcesAnchor)}
        onClose={closeMenus}
        MenuListProps={{ sx: { p: 0 } }}
        PaperProps={{ sx: { mt: 1, width: 720, maxWidth: 'calc(100vw - 32px)', borderRadius: 2, overflow: 'hidden' } }}
      >
        <Box sx={{ p: 2.4, bgcolor: trovanColors.stone[0], color: trovanColors.black[950] }}>
          <Typography component="h2" sx={{ color: trovanColors.black[950], fontFamily: trovanTypography.brandFontFamily, fontSize: 28, lineHeight: 1 }}>
            Launch resources
          </Typography>
          <Typography sx={{ mt: 0.8, color: alpha(trovanColors.black[900], 0.66), maxWidth: 540 }}>
            Prepare for a pilot, review security practices or get help with your workspace.
          </Typography>
          <Box sx={{ mt: 2, display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' }, gap: 1.2 }}>
            {resourceMegaMenuItems.map((item) => (
              <MegaMenuCard key={item.href} href={item.href} title={item.label} body={item.body} icon={item.icon} onClick={closeMenus} />
            ))}
          </Box>
        </Box>
      </Menu>
      <Menu anchorEl={companyAnchor} open={Boolean(companyAnchor)} onClose={closeMenus}>
        {companyLinks.map((item) => (
          <MenuItem key={item.href} component={RouterLink} to={item.href} onClick={closeMenus}>
            {item.label}
          </MenuItem>
        ))}
      </Menu>

      <Drawer anchor="right" open={mobileOpen} onClose={() => setMobileOpen(false)}>
        <Box sx={{ width: 310, p: 2.5, bgcolor: trovanColors.black[950], color: '#FFF8ED', minHeight: '100%' }}>
          <Stack direction="row" alignItems="center" justifyContent="space-between">
            <BrandLockup width={154} />
            <IconButton aria-label="Close navigation" onClick={() => setMobileOpen(false)} sx={{ color: '#FFF8ED' }}>
              <CloseRoundedIcon />
            </IconButton>
          </Stack>
          <Stack spacing={1.5} sx={{ mt: 3 }}>
            {mobileSections.map((section) => (
              <Box key={section.title} sx={{ p: 1.2, borderRadius: 1.5, border: `1px solid ${alpha('#FFF8ED', 0.1)}`, bgcolor: alpha('#FFF8ED', 0.04) }}>
                <Typography sx={{ px: 1, color: trovanColors.copper[200], fontWeight: 900, fontSize: 12, textTransform: 'uppercase' }}>
                  {section.title}
                </Typography>
                <Stack spacing={0.2} sx={{ mt: 0.8 }}>
                  {section.links.map((item) => (
                    <Button key={`${section.title}-${item.href}-${item.label}`} component={RouterLink} to={item.href} onClick={closeMenus} sx={{ justifyContent: 'flex-start', color: '#FFF8ED' }}>
                      {item.label}
                    </Button>
                  ))}
                </Stack>
              </Box>
            ))}
            <Divider sx={{ borderColor: alpha('#FFF8ED', 0.15), my: 1 }} />
            <Button
              variant="contained"
              onClick={() => {
                closeMenus();
                onOpenRequest('Book demo');
              }}
            >
              {BOOK_DEMO_CTA}
            </Button>
            <Button component="a" href="/login" onClick={closeMenus} variant="outlined">Sign in</Button>
          </Stack>
        </Box>
      </Drawer>
    </Box>
  );
}

function PublicFooter({
  onCookiePreferences,
  onContact,
}: {
  onCookiePreferences: () => void;
  onContact: () => void;
}) {
  return (
    <Box component="footer" data-testid="public-footer" sx={{ bgcolor: trovanColors.black[950], color: '#FFF8ED', py: { xs: 6, md: 7 }, borderTop: `1px solid ${alpha('#FFF8ED', 0.1)}` }}>
      <Box sx={{ width: sectionWidth, mx: 'auto' }}>
        <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', lg: '0.9fr 1.4fr' }, gap: 4 }}>
          <Box>
            <BrandLockup width={172} />
            <Typography sx={{ mt: 2, color: alpha('#FFF8ED', 0.68), maxWidth: 430 }}>
              Route planning, dispatch, driver execution, customer tracking, and proof for delivery and distribution operators.
            </Typography>
            <Stack direction="row" spacing={1.2} flexWrap="wrap" useFlexGap sx={{ mt: 2.5 }}>
              <Button variant="contained" onClick={onContact}>Contact</Button>
              <Button variant="outlined" startIcon={<CookieRoundedIcon />} onClick={onCookiePreferences}>Cookie preferences</Button>
            </Stack>
          </Box>
          <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr 1fr', md: 'repeat(4, 1fr)' }, gap: 2.4 }}>
            {footerGroups.map((group) => (
              <Box key={group.label}>
                <Typography sx={{ fontWeight: 900, color: '#FFF8ED', mb: 1 }}>{group.label}</Typography>
                <Stack spacing={0.4}>
                  {group.links.map((link) => (
                    <Button
                      key={link.href}
                      component={RouterLink}
                      to={link.href}
                      sx={{ justifyContent: 'flex-start', px: 0, color: alpha('#FFF8ED', 0.66), fontSize: 14, textTransform: 'none' }}
                    >
                      {link.label}
                    </Button>
                  ))}
                </Stack>
              </Box>
            ))}
          </Box>
        </Box>
        <Divider sx={{ my: 3, borderColor: alpha('#FFF8ED', 0.12) }} />
        <Typography sx={{ color: alpha('#FFF8ED', 0.5), fontSize: 13 }}>
          © 2026 Trovan. Route planning and dispatch software for delivery teams.
        </Typography>
      </Box>
    </Box>
  );
}

function MarketingShell({
  children,
  onOpenRequest,
  onCookiePreferences,
}: {
  children: ReactNode;
  onOpenRequest: (requestType: RequestType, inputs?: AuditInputs, notes?: string) => void;
  onCookiePreferences: () => void;
}) {
  return (
    <Box className="buyer-shell" data-testid="public-site-shell" sx={{ minHeight: '100vh', bgcolor: trovanColors.stone[0], color: trovanColors.black[950] }}>
      <a className="buyer-skip" href="#public-content">Skip to content</a>
      <PublicHeader onOpenRequest={(requestType) => onOpenRequest(requestType)} />
      <Box component="main" id="public-content" tabIndex={-1}>{children}</Box>
      <PublicFooter
        onCookiePreferences={onCookiePreferences}
        onContact={() => onOpenRequest('Book demo')}
      />
    </Box>
  );
}

function Kicker({ children, dark = false }: { children: React.ReactNode; dark?: boolean }) {
  return (
    <Typography sx={{ color: dark ? trovanColors.copper[200] : trovanColors.copper[700], fontWeight: 900, fontSize: 13, textTransform: 'uppercase', letterSpacing: 0 }}>
      {children}
    </Typography>
  );
}

function SectionHeader({
  kicker,
  title,
  body,
  dark = false,
  titleComponent,
  titleSx,
}: {
  kicker?: string;
  title: string;
  body: string;
  dark?: boolean;
  titleComponent?: ElementType;
  titleSx?: Record<string, unknown>;
}) {
  const TitleComponent: ElementType = titleComponent ?? 'h2';

  return (
    <Stack direction={{ xs: 'column', md: 'row' }} justifyContent="space-between" spacing={3} sx={{ mb: 3.5 }}>
      <Box sx={{ maxWidth: 720 }}>
        {kicker ? <Kicker dark={dark}>{kicker}</Kicker> : null}
        <Typography component={TitleComponent} variant="h2" sx={{ mt: kicker ? 0.8 : 0, fontFamily: trovanTypography.brandFontFamily, fontSize: { xs: 38, md: 56 }, lineHeight: 1, ...titleSx }}>
          {title}
        </Typography>
      </Box>
      <Typography sx={{ color: dark ? alpha('#FFF8ED', 0.68) : alpha(trovanColors.black[900], 0.68), fontSize: 18, maxWidth: 440 }}>
        {body}
      </Typography>
    </Stack>
  );
}

function ProductFrameHeader({
  detail = 'Route ops view',
}: {
  detail?: string;
}) {
  return (
    <Box
      sx={{
        minHeight: 36,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 1.2,
        px: 1.4,
        borderBottom: `1px solid ${alpha('#FFF8ED', 0.1)}`,
      }}
    >
      <Stack direction="row" spacing={0.8} alignItems="center" sx={{ minWidth: 0 }}>
        <Box
          aria-hidden="true"
          sx={{
            width: 20,
            height: 20,
            borderRadius: 0.7,
            display: 'grid',
            placeItems: 'center',
            bgcolor: trovanColors.copper[600],
            color: '#FFF8ED',
            fontSize: 12,
            fontWeight: 900,
            fontFamily: trovanTypography.uiFontFamily,
            flex: '0 0 auto',
          }}
        >
          T
        </Box>
        <Typography sx={{ color: '#FFF8ED', fontSize: 12.5, fontWeight: 900, whiteSpace: 'nowrap' }}>
          Trovan workspace preview
        </Typography>
      </Stack>
      <Typography
        sx={{
          display: { xs: 'none', sm: 'block' },
          color: alpha('#FFF8ED', 0.58),
          fontSize: 12,
          fontWeight: 800,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
      >
        {detail}
      </Typography>
    </Box>
  );
}

type MarketingScreenshotCallout = {
  label: string;
  x: number;
  y: number;
  align?: 'left' | 'right' | 'center';
};

function MarketingScreenshotFrame({
  title,
  caption,
  imageSrc,
  imageAvifSrc,
  imageWebpSrc,
  imageAlt,
  variant = 'desktop',
  callouts = [],
  badges = [],
  priority = false,
  overlay,
}: {
  title: string;
  caption?: string;
  imageSrc: string;
  imageAvifSrc?: string;
  imageWebpSrc?: string;
  imageAlt: string;
  variant?: 'desktop' | 'mobile' | 'split' | 'map';
  callouts?: MarketingScreenshotCallout[];
  badges?: string[];
  priority?: boolean;
  overlay?: ReactNode;
}) {
  const isMobile = variant === 'mobile';
  const aspectRatio = isMobile ? '9 / 13' : variant === 'map' ? '16 / 10' : '16 / 10';
  const generatedWebpStem = imageWebpSrc ? undefined : productWebpStem(imageSrc);
  const imageSizes = isMobile ? '(max-width: 600px) 84vw, 350px' : '(max-width: 900px) 94vw, 980px';
  return (
    <Box
      data-testid="product-app-frame"
      sx={{
        borderRadius: 2,
        bgcolor: '#151210',
        border: `1px solid ${alpha(trovanColors.copper[300], 0.16)}`,
        boxShadow: '0 30px 90px rgba(0,0,0,0.32)',
        overflow: 'hidden',
      }}
    >
      <ProductFrameHeader detail={title} />
      <Box
        sx={{
          position: 'relative',
          aspectRatio: { xs: isMobile ? '9 / 13' : '4 / 3', sm: aspectRatio },
          bgcolor: trovanColors.black[800],
          overflow: 'hidden',
        }}
      >
        <Box
          component="picture"
          sx={{
            display: 'block',
            width: '100%',
            height: '100%',
          }}
        >
          {imageAvifSrc ? <source srcSet={imageAvifSrc} type="image/avif" /> : null}
          {generatedWebpStem ? (
            <>
              <source
                media="(max-width: 600px)"
                srcSet={`${generatedWebpStem}-640.webp 640w, ${generatedWebpStem}-768.webp 768w`}
                sizes={isMobile ? '84vw' : '94vw'}
                type="image/webp"
              />
              <source
                srcSet={`${generatedWebpStem}-768.webp 768w, ${generatedWebpStem}.webp 1440w`}
                sizes={imageSizes}
                type="image/webp"
              />
            </>
          ) : imageWebpSrc ? <source srcSet={imageWebpSrc} sizes={imageSizes} type="image/webp" /> : null}
          <Box
            component="img"
            src={imageSrc}
            srcSet={`${imageSrc} 1x`}
            sizes={imageSizes}
            alt={imageAlt}
            loading={priority ? 'eager' : 'lazy'}
            decoding="async"
            fetchPriority={priority ? 'high' : 'auto'}
            width={isMobile ? 390 : 1440}
            height={isMobile ? 844 : 900}
            sx={{
              display: 'block',
              width: '100%',
              height: '100%',
              boxSizing: 'border-box',
              objectFit: 'contain',
              objectPosition: 'top center',
              p: isMobile ? 0.8 : { xs: 1, md: 1.4 },
            }}
          />
        </Box>
        {overlay ? (
          <Box sx={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}>
            {overlay}
          </Box>
        ) : null}
        {callouts.map((callout) => (
          <Box
            key={`${callout.label}-${callout.x}-${callout.y}`}
            sx={{
              position: 'absolute',
              left: `${callout.x}%`,
              top: `${callout.y}%`,
              display: { xs: 'none', sm: 'block' },
              transform: callout.align === 'right' ? 'translateX(-100%)' : callout.align === 'center' ? 'translateX(-50%)' : 'none',
              px: 1,
              py: 0.55,
              borderRadius: 1,
              bgcolor: alpha('#0A0705', 0.84),
              border: `1px solid ${alpha('#FFF8ED', 0.18)}`,
              color: '#FFF8ED',
              fontSize: 12,
              fontWeight: 900,
              boxShadow: '0 10px 24px rgba(0,0,0,0.28)',
              maxWidth: 180,
            }}
          >
            {callout.label}
          </Box>
        ))}
      </Box>
      {caption || badges.length ? (
        <Box sx={{ px: 1.5, py: 1.2, borderTop: `1px solid ${alpha('#FFF8ED', 0.1)}`, display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
          {caption ? <Typography sx={{ color: alpha('#FFF8ED', 0.7), fontSize: 13 }}>{caption}</Typography> : null}
          {badges.map((badge) => (
            <Box key={badge} sx={{ px: 0.9, py: 0.4, borderRadius: 999, bgcolor: alpha(trovanColors.copper[300], 0.14), color: trovanColors.copper[100], fontSize: 11, fontWeight: 900 }}>
              {badge}
            </Box>
          ))}
        </Box>
      ) : null}
    </Box>
  );
}

function ScreenshotFrame({
  src,
  alt,
  caption,
}: {
  src: string;
  alt: string;
  caption?: string;
  fit?: 'cover' | 'contain';
}) {
  return (
    <MarketingScreenshotFrame
      title={caption ?? 'Product view'}
      imageSrc={src}
      imageAlt={alt}
      variant="desktop"
    />
  );
}

function MobileAppProofFrame({ src, alt }: { src: string; alt: string }) {
  return (
    <Box
      aria-label="Trovan Driver mobile app preview"
      sx={{
        display: 'grid',
        gridTemplateColumns: { xs: '1fr', md: '0.72fr 0.28fr' },
        gap: { xs: 2, md: 2.4 },
        alignItems: 'center',
        borderRadius: 2,
        bgcolor: '#151210',
        border: `1px solid ${alpha(trovanColors.copper[300], 0.16)}`,
        boxShadow: '0 30px 90px rgba(0,0,0,0.32)',
        p: { xs: 2, md: 2.6 },
      }}
    >
      <Box
        sx={{
          mx: 'auto',
          width: { xs: 'min(320px, 100%)', md: 350 },
          borderRadius: 4,
          bgcolor: '#080706',
          border: `1px solid ${alpha('#FFF8ED', 0.14)}`,
          boxShadow: '0 22px 70px rgba(0,0,0,0.42)',
          p: 1.1,
        }}
      >
        <Box sx={{ height: 22, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <Box sx={{ width: 74, height: 5, borderRadius: 999, bgcolor: alpha('#FFF8ED', 0.26) }} />
        </Box>
        <Box
          component="img"
          src={src}
          alt={alt}
          loading="lazy"
          decoding="async"
          sx={{
            display: 'block',
            width: '100%',
            aspectRatio: '9 / 13',
            objectFit: 'contain',
            objectPosition: 'top center',
            bgcolor: trovanColors.black[900],
            borderRadius: 2.8,
          }}
        />
      </Box>
      <Box>
        <Typography sx={{ color: trovanColors.copper[200], fontWeight: 900, fontSize: 13, textTransform: 'uppercase', letterSpacing: 0 }}>
          Driver mobile app proof
        </Typography>
        <Typography variant="h4" sx={{ mt: 1, color: '#FFF8ED', fontFamily: trovanTypography.brandFontFamily, fontSize: { xs: 30, md: 38 }, lineHeight: 1 }}>
          Built for the phone in the cab
        </Typography>
        <Typography sx={{ mt: 1.2, color: alpha('#FFF8ED', 0.68), lineHeight: 1.55 }}>
          Stops, proof, notes, and dispatch context stay readable in a focused mobile route view.
        </Typography>
      </Box>
    </Box>
  );
}

function DispatchWorkflowFrame() {
  return (
    <Box
      aria-label="Dispatch workflow preview"
      data-testid="product-app-frame"
      sx={{
        borderRadius: 2,
        bgcolor: '#151210',
        border: `1px solid ${alpha(trovanColors.copper[300], 0.16)}`,
        boxShadow: '0 30px 90px rgba(0,0,0,0.32)',
        overflow: 'hidden',
      }}
    >
      <ProductFrameHeader detail="Dispatch workflow" />
      <Box sx={{ p: { xs: 1.2, md: 1.6 }, bgcolor: trovanColors.black[900] }}>
        <Box sx={{ display: 'grid', gap: 1.2 }}>
          <Box sx={{ p: 1.2, borderRadius: 1.5, bgcolor: alpha('#FFF8ED', 0.04), border: `1px solid ${alpha('#FFF8ED', 0.08)}` }}>
            <Typography sx={{ color: trovanColors.copper[200], fontWeight: 900, fontSize: 12, textTransform: 'uppercase' }}>
              Live board
            </Typography>
            <Typography sx={{ mt: 0.45, color: '#FFF8ED', fontWeight: 900 }}>
              Dispatch sees multiple route lanes, active assignments, and the current route detail together.
            </Typography>
            <Box
              component="img"
              src="/marketing/product-dispatch.png"
              alt="Current Trovan dispatch board with unassigned jobs, active routes, live map, and exception communications"
              loading="lazy"
              decoding="async"
              sx={{ display: 'block', width: '100%', mt: 1, borderRadius: 1.2, border: `1px solid ${alpha('#FFF8ED', 0.08)}`, objectFit: 'contain', objectPosition: 'top center' }}
            />
          </Box>
          <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '1fr 1fr' }, gap: 1.2 }}>
            <Box sx={{ p: 1.2, borderRadius: 1.5, bgcolor: alpha('#FFF8ED', 0.04), border: `1px solid ${alpha('#FFF8ED', 0.08)}` }}>
              <Typography sx={{ color: trovanColors.copper[200], fontWeight: 900, fontSize: 12, textTransform: 'uppercase' }}>
                Jobs waiting
              </Typography>
              <Typography sx={{ mt: 0.45, color: '#FFF8ED', fontWeight: 900 }}>
                The queue shows the work already staged for routing and dispatch.
              </Typography>
              <Box
                component="img"
                src="/marketing/jobs-queue.png"
                alt="Trovan jobs queue showing staged work already in the routing system"
                loading="lazy"
                decoding="async"
                sx={{ display: 'block', width: '100%', mt: 1, borderRadius: 1.2, border: `1px solid ${alpha('#FFF8ED', 0.08)}`, objectFit: 'contain', objectPosition: 'top center' }}
              />
            </Box>
            <Box sx={{ p: 1.2, borderRadius: 1.5, bgcolor: alpha('#FFF8ED', 0.04), border: `1px solid ${alpha('#FFF8ED', 0.08)}` }}>
              <Typography sx={{ color: trovanColors.copper[200], fontWeight: 900, fontSize: 12, textTransform: 'uppercase' }}>
                Exception context
              </Typography>
              <Typography sx={{ mt: 0.45, color: '#FFF8ED', fontWeight: 900 }}>
                Route issues stay attached to the lane, not in a separate text thread.
              </Typography>
              <Box
                component="img"
                src="/marketing/dispatch-exceptions.png"
                alt="Trovan exception queue showing route risk, operator actions, and route context"
                loading="lazy"
                decoding="async"
                sx={{ display: 'block', width: '100%', mt: 1, borderRadius: 1.2, border: `1px solid ${alpha('#FFF8ED', 0.08)}`, objectFit: 'contain', objectPosition: 'top center' }}
              />
            </Box>
          </Box>
          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
            {[
              '6 jobs visible in queue',
              '4 route lanes on screen',
              'exceptions tied to the route record',
            ].map((badge) => (
              <Box key={badge} sx={{ px: 1.1, py: 0.7, borderRadius: 999, bgcolor: alpha(trovanColors.copper[300], 0.14), color: trovanColors.copper[100], fontSize: 11, fontWeight: 900 }}>
                {badge}
              </Box>
            ))}
          </Stack>
        </Box>
      </Box>
    </Box>
  );
}

function PlatformOverviewFrame() {
  return (
    <Box
      aria-label="Platform overview preview"
      data-testid="product-app-frame"
      sx={{
        borderRadius: 2,
        bgcolor: '#151210',
        border: `1px solid ${alpha(trovanColors.copper[300], 0.16)}`,
        boxShadow: '0 30px 90px rgba(0,0,0,0.32)',
        overflow: 'hidden',
      }}
    >
      <ProductFrameHeader detail="Platform overview" />
      <Box sx={{ p: { xs: 1.2, md: 1.6 }, bgcolor: trovanColors.black[900], display: 'grid', gap: 1.2 }}>
        <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '1fr 1fr' }, gap: 1.2 }}>
          <Box sx={{ p: 1.2, borderRadius: 1.5, bgcolor: alpha('#FFF8ED', 0.04), border: `1px solid ${alpha('#FFF8ED', 0.08)}` }}>
            <Typography sx={{ color: trovanColors.copper[200], fontWeight: 900, fontSize: 12, textTransform: 'uppercase' }}>
              Planning
            </Typography>
            <Typography sx={{ mt: 0.45, color: '#FFF8ED', fontWeight: 900 }}>
              Build, balance, and review routes before dispatch takes over.
            </Typography>
            <Box
              component="img"
              src="/marketing/product-routing-exceptions.png"
              alt="Current Trovan route planning workspace showing route exceptions, stops, and publish-ready totals"
              loading="lazy"
              decoding="async"
              sx={{ display: 'block', width: '100%', mt: 1, borderRadius: 1.2, border: `1px solid ${alpha('#FFF8ED', 0.08)}`, objectFit: 'contain', objectPosition: 'top center' }}
            />
          </Box>
          <Box sx={{ p: 1.2, borderRadius: 1.5, bgcolor: alpha('#FFF8ED', 0.04), border: `1px solid ${alpha('#FFF8ED', 0.08)}` }}>
            <Typography sx={{ color: trovanColors.copper[200], fontWeight: 900, fontSize: 12, textTransform: 'uppercase' }}>
              Dispatch
            </Typography>
            <Typography sx={{ mt: 0.45, color: '#FFF8ED', fontWeight: 900 }}>
              Run active routes, watch the queue, and resolve issues in one view.
            </Typography>
            <Box
              component="img"
              src="/marketing/product-dispatch.png"
              alt="Current Trovan dispatch board with unassigned jobs, active routes, live map, and exception communications"
              loading="lazy"
              decoding="async"
              sx={{ display: 'block', width: '100%', mt: 1, borderRadius: 1.2, border: `1px solid ${alpha('#FFF8ED', 0.08)}`, objectFit: 'contain', objectPosition: 'top center' }}
            />
          </Box>
        </Box>
        <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '1fr 1fr' }, gap: 1.2 }}>
          <Box sx={{ p: 1.2, borderRadius: 1.5, bgcolor: alpha('#FFF8ED', 0.04), border: `1px solid ${alpha('#FFF8ED', 0.08)}` }}>
            <Typography sx={{ color: trovanColors.copper[200], fontWeight: 900, fontSize: 12, textTransform: 'uppercase' }}>
              Tracking
            </Typography>
            <Typography sx={{ mt: 0.45, color: '#FFF8ED', fontWeight: 900 }}>
              Keep support and customers aligned with live route progress.
            </Typography>
            <Box
              component="img"
              src="/marketing/product-tracking.png"
              alt="Current Trovan tracking workspace showing live telemetry and route visibility"
              loading="lazy"
              decoding="async"
              sx={{ display: 'block', width: '100%', mt: 1, borderRadius: 1.2, border: `1px solid ${alpha('#FFF8ED', 0.08)}`, objectFit: 'contain', objectPosition: 'top center' }}
            />
          </Box>
          <Box sx={{ p: 1.2, borderRadius: 1.5, bgcolor: alpha('#FFF8ED', 0.04), border: `1px solid ${alpha('#FFF8ED', 0.08)}` }}>
            <Typography sx={{ color: trovanColors.copper[200], fontWeight: 900, fontSize: 12, textTransform: 'uppercase' }}>
              Proof
            </Typography>
            <Typography sx={{ mt: 0.45, color: '#FFF8ED', fontWeight: 900 }}>
              Review notes, timestamps, and delivery evidence after every stop.
            </Typography>
            <Box
              component="img"
              src="/marketing/product-proof.png"
              alt="Current Trovan proof-of-delivery workspace with delivery status, route links, filters, and evidence details"
              loading="lazy"
              decoding="async"
              sx={{ display: 'block', width: '100%', mt: 1, borderRadius: 1.2, border: `1px solid ${alpha('#FFF8ED', 0.08)}`, objectFit: 'contain', objectPosition: 'top center' }}
            />
          </Box>
        </Box>
      </Box>
    </Box>
  );
}

function productProofTitle(key: string) {
  if (key === 'dispatch') return 'Keep route execution visible after publish';
  if (key === 'drive') return 'Give drivers the next best action';
  if (key === 'track') return 'Reduce customer where-is-it calls';
  if (key === 'proof') return 'Review the outcome of each stop';
  return 'Plan routes before they become dispatch problems';
}

function workflowCtaLabel(key: string) {
  if (key === 'plan') return 'See planning workflow';
  if (key === 'dispatch') return 'See dispatch workflow';
  if (key === 'drive') return 'See driver flow';
  if (key === 'track') return 'See tracking page';
  if (key === 'proof') return 'See proof record';
  return 'See workflow';
}

function RouteMotionVideo() {
  const sectionRef = useRef<HTMLDivElement | null>(null);
  const [shouldLoadVideo, setShouldLoadVideo] = useState(false);

  useEffect(() => {
    if (shouldLoadVideo) return undefined;
    const section = sectionRef.current;
    if (!section || !('IntersectionObserver' in window)) {
      setShouldLoadVideo(true);
      return undefined;
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        setShouldLoadVideo(true);
        observer.disconnect();
      },
      { rootMargin: '320px 0px' },
    );
    observer.observe(section);
    return () => observer.disconnect();
  }, [shouldLoadVideo]);

  return (
    <Box ref={sectionRef} sx={{ py: { xs: 7, md: 9 }, bgcolor: trovanColors.stone[25], color: trovanColors.black[950] }}>
      <Box sx={{ width: sectionWidth, mx: 'auto', display: 'grid', gridTemplateColumns: { xs: '1fr', lg: '0.72fr 1.28fr' }, gap: 3, alignItems: 'center' }}>
        <Box>
          <Typography variant="h2" sx={{ mt: 1, fontFamily: trovanTypography.brandFontFamily, fontSize: { xs: 38, md: 52 }, lineHeight: 1 }}>
            Watch a route day in 35 seconds.
          </Typography>
          <Typography sx={{ mt: 1.5, color: alpha(trovanColors.black[900], 0.68), fontSize: 18, lineHeight: 1.55 }}>
            Follow a sample delivery from the dispatcher’s plan to the driver’s proof of delivery. No account needed.
          </Typography>
        </Box>
        <Box sx={{ borderRadius: 2, bgcolor: '#151210', border: `1px solid ${alpha(trovanColors.copper[300], 0.16)}`, boxShadow: '0 30px 90px rgba(0,0,0,0.32)', overflow: 'hidden' }}>
          <ProductFrameHeader detail="Recorded in the current Trovan preview" />
          <Box
            component="video"
            controls
            muted
            playsInline
            preload={shouldLoadVideo ? 'metadata' : 'none'}
            poster={PRODUCT_TOUR_POSTER_SRC}
            aria-label="Trovan product tour recording from dashboard through customer tracking"
            sx={{ display: 'block', width: '100%', aspectRatio: '16 / 10', bgcolor: '#0C0907' }}
          >
            {shouldLoadVideo ? <source src={PRODUCT_TOUR_VIDEO_SRC} type="video/mp4" /> : null}
            <track kind="captions" src={PRODUCT_TOUR_CAPTIONS_SRC} srcLang="en" label="English" />
            Your browser does not support the Trovan product-tour video.
          </Box>
          <Stack
            direction="row"
            spacing={0.8}
            flexWrap="wrap"
            sx={{ p: 1.4, borderTop: `1px solid ${alpha('#FFF8ED', 0.12)}` }}
          >
            {['Dashboard', 'Planning', 'Dispatch', 'Execution', 'Tracking', 'Proof', 'Customer view'].map((chapter) => (
              <Box key={chapter} sx={{ px: 1, py: 0.45, borderRadius: 999, color: alpha('#FFF8ED', 0.78), border: `1px solid ${alpha('#FFF8ED', 0.16)}`, fontSize: 11, fontWeight: 900 }}>
                {chapter}
              </Box>
            ))}
          </Stack>
        </Box>
      </Box>
    </Box>
  );
}

function ConnectedRouteProofSection() {
  return (
    <Box sx={{ mt: 4 }}>
      <Box sx={{ p: 2.4, borderRadius: 1.5, bgcolor: '#FFFFFF', border: `1px solid ${alpha(trovanColors.black[900], 0.1)}` }}>
        <Typography sx={{ color: trovanColors.copper[700], fontWeight: 900, fontSize: 13, textTransform: 'uppercase', letterSpacing: 0 }}>
          Route visualization
        </Typography>
        <Typography variant="h3" sx={{ mt: 1, fontFamily: trovanTypography.brandFontFamily, fontSize: { xs: 34, md: 44 }, lineHeight: 1 }}>
          Rebalance routes without losing operational context.
        </Typography>
        <Typography sx={{ mt: 1.4, color: alpha(trovanColors.black[900], 0.68), fontSize: 18, lineHeight: 1.55 }}>
          See the impacted stops, route lanes, and map context before you publish a route change.
        </Typography>
      </Box>
      <Box sx={{ mt: 2.2 }}>
        <ScreenshotFrame
          src="/marketing/product-routing-all-routes.png"
          alt="Current Trovan all-routes planning map with unassigned jobs, route summaries, and connected map context"
          caption="Route planning workspace"
        />
      </Box>
    </Box>
  );
}

function ProductProofTabs() {
  const tabs = workflowPages;
  const [activeKey, setActiveKey] = useState(tabs[0].key);
  const activeTab = tabs.find((tab) => tab.key === activeKey) ?? tabs[0];
  const panelId = 'product-proof-panel';

  const handleProductTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const nextIndex =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? tabs.length - 1
          : event.key === 'ArrowRight'
            ? (index + 1) % tabs.length
            : (index - 1 + tabs.length) % tabs.length;
    setActiveKey(tabs[nextIndex].key);
    document.getElementById(`product-proof-tab-${tabs[nextIndex].key}`)?.focus();
  };

  return (
    <div className="buyer-tab-system">
      <div role="tablist" aria-label="Product proof" className="buyer-tab-list">
        {tabs.map((tab, index) => (
          <button type="button" key={tab.key} id={`product-proof-tab-${tab.key}`}
            role="tab" aria-selected={activeKey === tab.key} aria-controls={panelId}
            tabIndex={activeKey === tab.key ? 0 : -1}
            onClick={() => setActiveKey(tab.key)}
            onKeyDown={(event) => handleProductTabKeyDown(event, index)}>
            {tab.navLabel}
          </button>
        ))}
      </div>
      <div id={panelId} role="tabpanel" aria-labelledby={`product-proof-tab-${activeTab.key}`} tabIndex={0} className="buyer-panel">
        <div>
          <h3>{productProofTitle(activeTab.key)}</h3>
          <ul>{activeTab.capabilities.map(capability => <li key={capability}>{capability}</li>)}</ul>
          <RouterLink to={activeTab.path}>{workflowCtaLabel(activeTab.key)}</RouterLink>
        </div>
        <div className={`buyer-workflow-image${['drive', 'track'].includes(activeTab.key) ? ' portrait' : ''}`}>
          {activeTab.key === 'plan' ? <PlannerPreview /> : <ScreenshotFrame src={activeTab.image} alt={activeTab.imageAlt} caption={activeTab.navLabel} />}
        </div>
      </div>
    </div>
  );
}

function PlannerPreview() {
  const [expanded, setExpanded] = useState(false);
  const description = 'Trovan route planner showing draft checks, planned mileage and route summaries for a sample fleet';
  return (
    <figure className="buyer-product">
      <button type="button" className="buyer-expand" aria-label="Enlarge route planning preview" onClick={() => setExpanded(true)}>
        <picture>
          <source type="image/webp" srcSet="/marketing/pilot-planner-preview-640.webp 640w, /marketing/pilot-planner-preview-768.webp 768w, /marketing/pilot-planner-preview.webp 1650w" sizes="(min-width: 800px) min(56vw, 680px), 94vw" />
          <img src="/marketing/pilot-planner-preview.png" alt={description} width="1650" height="1350" loading="lazy" />
        </picture>
      </button>
      <figcaption><strong>Route planning workspace</strong><span>Sample fleet · Select to enlarge</span></figcaption>
      <Dialog open={expanded} onClose={() => setExpanded(false)} fullWidth maxWidth="lg" aria-labelledby="planner-preview-title">
        <DialogTitle id="planner-preview-title">Route planning preview</DialogTitle>
        <DialogContent dividers tabIndex={0} role="region" aria-label="Scrollable route planning screenshot"><img className="buyer-expanded-image" src="/marketing/pilot-planner-preview.webp" width="1650" height="1350" alt={description} /></DialogContent>
        <Typography sx={{ mx: 3, mt: 1, fontSize: 14 }}>Scroll within the preview to inspect the full workspace.</Typography>
        <Button onClick={() => setExpanded(false)} sx={{ alignSelf: 'flex-end', m: 1 }}>Close preview</Button>
      </Dialog>
    </figure>
  );
}

type RoiInputs = {
  routesPerDay: number;
  stopsPerRoute: number;
  deliveryDaysPerWeek: number;
  avgDriverHourlyCost: number;
  avgMilesPerRoute: number;
  estimatedMinutesSavedPerRoute: number;
  estimatedMilesSavedPerRoute: number;
  failedDeliveryCost: number;
  failedDeliveriesAvoidedPerWeek: number;
  costPerMile: number;
};

const defaultRoiInputs: RoiInputs = {
  routesPerDay: 12,
  stopsPerRoute: 18,
  deliveryDaysPerWeek: 5,
  avgDriverHourlyCost: 28,
  avgMilesPerRoute: 42,
  estimatedMinutesSavedPerRoute: 18,
  estimatedMilesSavedPerRoute: 6,
  failedDeliveryCost: 85,
  failedDeliveriesAvoidedPerWeek: 3,
  costPerMile: 0.67,
};

function formatCurrency(value: number) {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(Math.max(0, value));
}

function RoiCalculator() {
  const [inputs, setInputs] = useState<RoiInputs>(defaultRoiInputs);
  const updateInput = (key: keyof RoiInputs, value: string) => {
    const nextValue = Number(value);
    setInputs((current) => ({ ...current, [key]: Number.isFinite(nextValue) ? Math.max(0, nextValue) : 0 }));
  };

  const routeRunsPerWeek = inputs.routesPerDay * inputs.deliveryDaysPerWeek;
  const totalStopsPerWeek = routeRunsPerWeek * inputs.stopsPerRoute;
  const weeklyLaborSavings =
    routeRunsPerWeek * (inputs.estimatedMinutesSavedPerRoute / 60) * inputs.avgDriverHourlyCost;
  const monthlyLaborSavings = weeklyLaborSavings * 4.33;
  const effectiveMilesSavedPerRoute = Math.min(
    inputs.estimatedMilesSavedPerRoute,
    inputs.avgMilesPerRoute,
  );
  const weeklyMileageSavings =
    routeRunsPerWeek * effectiveMilesSavedPerRoute * inputs.costPerMile;
  const monthlyMileageSavings = weeklyMileageSavings * 4.33;
  const monthlyFailedDeliverySavings =
    inputs.failedDeliveryCost * Math.min(inputs.failedDeliveriesAvoidedPerWeek, totalStopsPerWeek) * 4.33;
  const totalEstimatedMonthlySavings = monthlyLaborSavings + monthlyMileageSavings + monthlyFailedDeliverySavings;
  const routeRunsPerMonth = routeRunsPerWeek * 4.33;
  const estimatedSavingsPerRoute = routeRunsPerMonth > 0 ? totalEstimatedMonthlySavings / routeRunsPerMonth : 0;
  const scalePrice = assistedPilotPlanCatalog.find((plan) => plan.plan === 'professional' && plan.billingCadence === 'month')?.monthlyPriceUsd;
  const breakEvenRouteRuns = scalePrice != null && estimatedSavingsPerRoute > 0
    ? Math.ceil(scalePrice / estimatedSavingsPerRoute)
    : null;

  const fields: Array<{ key: keyof RoiInputs; label: string; helper?: string; step?: string }> = [
    { key: 'routesPerDay', label: 'Routes per day' },
    { key: 'stopsPerRoute', label: 'Stops per route' },
    { key: 'deliveryDaysPerWeek', label: 'Delivery days per week' },
    { key: 'avgDriverHourlyCost', label: 'Average driver hourly cost' },
    { key: 'avgMilesPerRoute', label: 'Average miles per route' },
    { key: 'estimatedMinutesSavedPerRoute', label: 'Estimated minutes saved per route' },
    { key: 'estimatedMilesSavedPerRoute', label: 'Estimated miles saved per route' },
    { key: 'failedDeliveryCost', label: 'Failed delivery cost' },
    { key: 'failedDeliveriesAvoidedPerWeek', label: 'Failed deliveries avoided per week' },
    { key: 'costPerMile', label: 'Cost per mile', step: '0.01' },
  ];

  return (
    <Box
      data-testid="roi-calculator"
      sx={{
        mt: 3,
        mb: 3,
        display: 'grid',
        gridTemplateColumns: { xs: '1fr', lg: '1.05fr 0.95fr' },
        gap: 2,
        alignItems: 'stretch',
      }}
    >
      <Box sx={{ p: 2.4, borderRadius: 1.6, bgcolor: '#FFFFFF', border: `1px solid ${alpha(trovanColors.black[900], 0.1)}` }}>
        <Typography variant="h3" sx={{ fontFamily: trovanTypography.brandFontFamily, fontSize: { xs: 32, md: 42 }, lineHeight: 1 }}>
          See what one route day costs you.
        </Typography>
        <Typography sx={{ mt: 1, color: alpha(trovanColors.black[900], 0.68), lineHeight: 1.55 }}>
          Use your current route data for a more accurate audit. These numbers are estimates, not guaranteed savings.
        </Typography>
        <Box sx={{ mt: 2.2, display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' }, gap: 1.2 }}>
          {fields.map((field) => (
            <TextField
              key={field.key}
              label={field.label}
              type="number"
              value={inputs[field.key]}
              inputProps={{ min: 0, step: field.step ?? '1' }}
              onChange={(event) => updateInput(field.key, event.target.value)}
              size="small"
              sx={{
                '& .MuiInputLabel-root': {
                  color: alpha(trovanColors.black[900], 0.68),
                  fontWeight: 800,
                },
                '& .MuiInputLabel-root.Mui-focused': {
                  color: trovanColors.copper[700],
                },
                '& .MuiInputBase-input': {
                  color: trovanColors.black[950],
                  fontWeight: 850,
                },
                '& .MuiOutlinedInput-root': {
                  bgcolor: trovanColors.stone[0],
                  '& fieldset': {
                    borderColor: alpha(trovanColors.black[900], 0.16),
                  },
                  '&:hover fieldset': {
                    borderColor: alpha(trovanColors.copper[600], 0.5),
                  },
                  '&.Mui-focused fieldset': {
                    borderColor: trovanColors.copper[600],
                  },
                },
              }}
            />
          ))}
        </Box>
        {inputs.estimatedMilesSavedPerRoute > inputs.avgMilesPerRoute ? (
          <Alert severity="warning" sx={{ mt: 1.4 }}>
            Estimated miles saved is capped at the average miles per route so savings cannot exceed the route itself.
          </Alert>
        ) : null}
        {inputs.failedDeliveriesAvoidedPerWeek > totalStopsPerWeek && (
          <Alert severity="warning" sx={{ mt: 1.4 }}>
            Avoided failures are capped at {totalStopsPerWeek.toLocaleString()} weekly {totalStopsPerWeek === 1 ? 'stop' : 'stops'}. A delivery can only be counted once.
          </Alert>
        )}
      </Box>

      <Box sx={{ p: 2.4, borderRadius: 1.6, bgcolor: trovanColors.black[950], color: '#FFF8ED', border: `1px solid ${alpha(trovanColors.copper[300], 0.18)}`, boxShadow: '0 22px 64px rgba(31,26,23,0.18)' }}>
        <Typography sx={{ color: trovanColors.copper[200], fontWeight: 900, fontSize: 13, textTransform: 'uppercase', letterSpacing: 0 }}>
          Estimated monthly savings from your inputs
        </Typography>
        <Typography sx={{ mt: 0.7, fontSize: { xs: 42, md: 56 }, lineHeight: 1, fontWeight: 950 }}>
          {formatCurrency(totalEstimatedMonthlySavings)}
        </Typography>
        <Typography sx={{ mt: 1, color: alpha('#FFF8ED', 0.66), lineHeight: 1.55 }}>
          Based on {Math.round(totalStopsPerWeek).toLocaleString()} weekly stops, current labor assumptions, mileage assumptions, and failed-delivery avoidance.
        </Typography>
        <Typography sx={{ mt: 0.8, color: alpha('#FFF8ED', 0.58), fontSize: 13.5, lineHeight: 1.45 }}>
          This is an estimate based on the values entered. A route audit uses your actual route data.
        </Typography>
        <Divider sx={{ my: 2, borderColor: alpha('#FFF8ED', 0.12) }} />
        <Stack spacing={1.2}>
          {[
            ['Labor savings', monthlyLaborSavings],
            ['Mileage/fuel savings', monthlyMileageSavings],
            ['Avoided failed-delivery cost', monthlyFailedDeliverySavings],
            ['Estimated savings per route', estimatedSavingsPerRoute],
          ].map(([label, value]) => (
            <Stack key={label as string} direction="row" justifyContent="space-between" gap={2}>
              <Typography sx={{ color: alpha('#FFF8ED', 0.68) }}>{label}</Typography>
              <Typography sx={{ fontWeight: 900 }}>{formatCurrency(value as number)}</Typography>
            </Stack>
          ))}
        </Stack>
        <Alert severity="info" icon={false} sx={{ mt: 2, bgcolor: alpha(trovanColors.copper[100], 0.13), color: '#FFF8ED', border: `1px solid ${alpha(trovanColors.copper[100], 0.2)}` }}>
          Break-even estimate against the Scale package: {scalePrice == null ? 'monthly price unavailable' : breakEvenRouteRuns == null ? 'needs route data' : `${breakEvenRouteRuns} route run${breakEvenRouteRuns === 1 ? '' : 's'}`}.
        </Alert>
      </Box>
    </Box>
  );
}

function PricingSection({
  onOpenRequest,
  compact = false,
  titleComponent,
}: {
  onOpenRequest: (requestType: RequestType, inputs?: AuditInputs, notes?: string) => void;
  compact?: boolean;
  titleComponent?: ElementType;
}) {
  if (compact) {
    return <section id="pricing" className="buyer-plan-index" aria-labelledby="home-pricing-title">
      <h2 id="home-pricing-title">Start with an assisted pilot</h2>
      <p>Choose the level of support your fleet needs. Trovan reviews the pilot with you before monthly billing begins.</p>
      <ul>{pricingPlans.map(plan => <li key={plan.name}>
        <h3>{plan.name}</h3><p>{plan.body}</p><strong>{plan.price}<small>{plan.cadence}</small></strong>
        <button type="button" onClick={() => onOpenRequest(plan.requestType, undefined, `Interested in the ${plan.name} pilot.`)}>{plan.cta}</button>
      </li>)}</ul>
      <RouterLink to="/pricing">Compare plans and estimate costs</RouterLink>
    </section>;
  }
  return (
    <Box id="pricing" sx={{ py: { xs: 7, md: 9 }, bgcolor: trovanColors.stone[25], color: trovanColors.black[950] }}>
      <Box sx={{ width: sectionWidth, mx: 'auto' }}>
        <SectionHeader
          title="Monthly pilot pricing"
          body="Plans are monthly. Trovan reviews each pilot with your team before billing begins. No free trial or public checkout."
          titleComponent={titleComponent}
        />
        <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: 'repeat(3, 1fr)' }, gap: 2 }}>
          {pricingPlans.map((plan) => (
            <Box key={plan.name} sx={{ display: 'flex', flexDirection: 'column', p: 2.4, borderRadius: 1.6, border: `1px solid ${plan.featured ? alpha(trovanColors.copper[500], 0.48) : alpha(trovanColors.black[900], 0.13)}`, bgcolor: plan.featured ? alpha(trovanColors.copper[50], 0.8) : '#FFFFFF', boxShadow: plan.featured ? '0 24px 64px rgba(169,99,33,0.16)' : 'none' }}>
              <Typography variant="h5" component="h3" sx={{ fontWeight: 900 }}>{plan.name}</Typography>
              <Stack direction="row" alignItems="baseline" spacing={0.5} sx={{ mt: 1 }}>
                <Typography sx={{ fontSize: 40, fontWeight: 900 }}>{plan.price}</Typography>
                {plan.cadence ? (
                  <Typography sx={{ color: alpha(trovanColors.black[900], 0.62), fontWeight: 800 }}>
                    {plan.cadence}
                  </Typography>
                ) : null}
              </Stack>
              <Typography sx={{ color: alpha(trovanColors.black[900], 0.66), minHeight: 48 }}>{plan.body}</Typography>
              <Divider sx={{ my: 2 }} />
              <Stack spacing={1} sx={{ flexGrow: 1 }}>
                {plan.features.map((feature) => (
                  <Stack key={feature} direction="row" spacing={1} alignItems="center">
                    <CheckRoundedIcon sx={{ color: trovanColors.semantic.success, fontSize: 19 }} />
                    <Typography>{feature}</Typography>
                  </Stack>
                ))}
              </Stack>
              <Button fullWidth variant={plan.featured ? 'contained' : 'outlined'} onClick={() => onOpenRequest(plan.requestType, undefined, `Interested in the ${plan.name} pilot.`)} sx={{ mt: 2.4, color: plan.featured ? '#FFFFFF' : trovanColors.copper[700], borderColor: alpha(trovanColors.copper[500], 0.5) }}>
                {plan.cta}
              </Button>
            </Box>
          ))}
        </Box>
        <Box sx={{ mt: 5 }}><RoiCalculator /></Box>
      </Box>
    </Box>
  );
}

function FinalCta({ onOpenRequest, title = 'Talk through your fleet’s route day' }: { onOpenRequest: (requestType: RequestType) => void; title?: string }) {
  return (
    <Box sx={{ bgcolor: trovanColors.stone[0], color: trovanColors.black[950], py: { xs: 7, md: 9 } }}>
      <Box sx={{ width: 'min(960px, calc(100% - 32px))', mx: 'auto', textAlign: 'center' }}>
        <Typography variant="h2" sx={{ fontFamily: trovanTypography.brandFontFamily, fontSize: { xs: 40, md: 60 }, lineHeight: 1 }}>
          {title}
        </Typography>
        <Typography sx={{ mt: 1.5, color: alpha(trovanColors.black[900], 0.68), fontSize: 18 }}>
          Walk through planning, dispatch, the driver mobile app, customer tracking, and proof in one focused demo.
        </Typography>
        <Button onClick={() => onOpenRequest('Book demo')} variant="contained" size="large" sx={{ mt: 3 }}>
          {BOOK_DEMO_CTA}
        </Button>
      </Box>
    </Box>
  );
}

function HomePage({ onOpenRequest }: { onOpenRequest: (requestType: RequestType, inputs?: AuditInputs, notes?: string) => void }) {
  return (
    <div className="buyer-home">
      <section id="platform" aria-labelledby="buyer-headline" className="buyer-hero">
        <div className="buyer-hero-inner">
          <div className="buyer-intro">
            <h1 id="buyer-headline">From depot <span>to doorstep.</span></h1>
            <p>Route planning, dispatch and proof of delivery for local fleets. Know what left the depot, what’s running late and what reached the door.</p>
            <div className="buyer-actions">
              <Button variant="contained" onClick={() => onOpenRequest('Implementation planning')}>Discuss a pilot</Button>
              <Button component={RouterLink} to="/demo" variant="text">Watch a demo</Button>
            </div>
            <p className="buyer-note">Explore the sample without an account or fleet data.</p>
          </div>
          <RouteStory />
        </div>
      </section>
      <section aria-labelledby="buyer-workflow" className="buyer-workflow">
        <div className="buyer-section-title">
          <h2 id="buyer-workflow">Inside the workspace</h2>
          <p>Choose a workflow to see what the team sees at each handoff.</p>
        </div>
        <ProductProofTabs />
      </section>
      <RouteMotionVideo />
      <PricingSection onOpenRequest={onOpenRequest} compact />
      <SecurityStrip />
    </div>
  );
}

function SecurityStrip() {
  return (
    <section className="buyer-trust" aria-labelledby="buyer-trust-title">
      <div>
        <h2 id="buyer-trust-title">Before you share route data</h2>
        <p>Talk through access, retention and support with Trovan before your first fleet import.</p>
      </div>
      <Button component={RouterLink} to="/security" variant="outlined">Review security practices</Button>
    </section>
  );
}

function ScenarioPreview() {
  return (
    <Box sx={{ bgcolor: trovanColors.stone[0], py: { xs: 7, md: 9 } }}>
      <Box sx={{ width: sectionWidth, mx: 'auto' }}>
        <SectionHeader
          kicker="Buyer clarity"
          title="What buyers usually want to confirm before rollout."
          body="Review what the team sees before the route leaves, what dispatch sees during the day, and what proof exists after completion."
        />
        <Box sx={{ p: 2.6, borderRadius: 1.6, bgcolor: '#FFFFFF', border: `1px solid ${alpha(trovanColors.black[900], 0.1)}` }}>
          <Stack spacing={1.2}>
            {[
              'Planning stays tied to route lanes, map context, and publish-ready decisions.',
              'Dispatch can run the day from one board instead of bouncing between tools.',
              'Drivers, customers, and proof records stay attached to the same route history.',
            ].map((item) => (
              <Stack key={item} direction="row" spacing={1.1} alignItems="flex-start">
                <CheckRoundedIcon sx={{ color: trovanColors.semantic.success, fontSize: 18, mt: '2px' }} />
                <Typography sx={{ color: alpha(trovanColors.black[900], 0.72), lineHeight: 1.55 }}>{item}</Typography>
              </Stack>
            ))}
          </Stack>
        </Box>
      </Box>
    </Box>
  );
}

function PlatformPage({ onOpenRequest }: { onOpenRequest: (requestType: RequestType) => void }) {
  return (
    <>
      <HeroLayout
        kicker="Platform"
        title="Trovan platform for delivery and distribution route days"
        body="Plan work, dispatch routes, guide drivers, track customers, and preserve proof from one last-mile operating picture."
        image="/marketing/product-dashboard.png"
        imageAlt="Current Trovan operations dashboard with live map, route performance, exceptions, and savings metrics"
        primaryCta={BOOK_DEMO_CTA}
        secondaryCta={PRODUCT_WALKTHROUGH_CTA}
        onPrimary={() => onOpenRequest('Book demo')}
        secondaryHref="/demo"
        media={<PlatformOverviewFrame />}
      />
      <Box sx={{ py: { xs: 7, md: 9 }, bgcolor: trovanColors.stone[25] }}>
        <Box sx={{ width: sectionWidth, mx: 'auto' }}>
          <SectionHeader title="Five workflows, one route day" body="Follow a job from the planning desk to the driver’s stop record." />
          <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: 'repeat(5, 1fr)' }, gap: 1.5 }}>
            {workflowPages.map((item) => (
              <Box key={item.path} component={RouterLink} to={item.path} sx={{ p: 2, borderRadius: 1.5, bgcolor: '#FFFFFF', border: `1px solid ${alpha(trovanColors.black[900], 0.1)}`, color: trovanColors.black[950], textDecoration: 'none', display: 'grid', alignContent: 'start', minHeight: 190 }}>
                <item.icon sx={{ color: trovanColors.copper[600] }} />
                <Typography sx={{ mt: 1.5, fontWeight: 900 }}>{item.navLabel}</Typography>
                <Typography sx={{ mt: 0.8, color: alpha(trovanColors.black[900], 0.68), fontSize: 14 }}>{item.outcome}</Typography>
              </Box>
            ))}
          </Box>
          <ConnectedRouteProofSection />
        </Box>
      </Box>
      <FinalCta onOpenRequest={(requestType) => onOpenRequest(requestType)} />
    </>
  );
}

function HeroLayout({
  kicker,
  title,
  body,
  image,
  imageAlt,
  primaryCta,
  secondaryCta,
  onPrimary,
  secondaryHref,
  media,
}: {
  kicker: string;
  title: string;
  body: string;
  image: string;
  imageAlt: string;
  primaryCta: string;
  secondaryCta: string;
  onPrimary: () => void;
  secondaryHref: string;
  media?: ReactNode;
}) {
  return (
    <section className="buyer-secondary">
      <div className="buyer-secondary-inner has-media">
        <div>
          <nav className="buyer-crumb" aria-label="Breadcrumb"><RouterLink to="/">Home</RouterLink><span aria-hidden="true"> / </span><span aria-current="page">{kicker}</span></nav>
          <h1>{title}</h1>
          <p>{body}</p>
          <div className="buyer-actions">
            <Button variant="contained" onClick={onPrimary}>{primaryCta}</Button>
            <Button component={RouterLink} to={secondaryHref} variant="text">{secondaryCta}</Button>
          </div>
        </div>
        {media ?? <ScreenshotFrame src={image} alt={imageAlt} caption="Product preview" />}
      </div>
    </section>
  );
}

function WorkflowPageView({ onOpenRequest }: { onOpenRequest: (requestType: RequestType) => void }) {
  const location = useLocation();
  const workflow = getWorkflowByPath(normalizePathname(location.pathname)) ?? workflowPages[0];

  return (
    <>
      <HeroLayout
        kicker={workflow.eyebrow}
        title={workflow.heading}
        body={workflow.body}
        image={workflow.image}
        imageAlt={workflow.imageAlt}
        primaryCta={BOOK_DEMO_CTA}
        secondaryCta={PRODUCT_WALKTHROUGH_CTA}
        secondaryHref="/demo"
        onPrimary={() => onOpenRequest('Book demo')}
        media={workflow.key === 'drive' ? <MobileAppProofFrame src={workflow.image} alt={workflow.imageAlt} /> : workflow.key === 'dispatch' ? <DispatchWorkflowFrame /> : undefined}
      />
      <Box sx={{ py: { xs: 7, md: 9 }, bgcolor: trovanColors.stone[0] }}>
        <Box sx={{ width: sectionWidth, mx: 'auto', display: 'grid', gridTemplateColumns: { xs: '1fr', lg: '0.9fr 1.1fr' }, gap: 4, alignItems: 'start' }}>
          <Box>
            <SectionHeader
              kicker="Operating problem"
              title={workflow.problem}
              body={workflow.outcome}
              titleSx={{ fontSize: { xs: 32, md: 44 }, lineHeight: { xs: 1.02, md: 1.04 }, maxWidth: 640 }}
            />
            <Button variant="contained" onClick={() => onOpenRequest('Book demo')}>Book demo</Button>
          </Box>
          <Box sx={{ display: 'grid', gap: 1.4 }}>
            {workflow.capabilities.map((capability, index) => (
              <Box key={capability} sx={{ p: 2, borderRadius: 1.4, border: `1px solid ${alpha(trovanColors.black[900], 0.1)}`, bgcolor: index === 0 ? alpha(trovanColors.copper[50], 0.76) : '#FFFFFF' }}>
                <Typography sx={{ color: trovanColors.copper[700], fontWeight: 900 }}>0{index + 1}</Typography>
                <Typography variant="h6" sx={{ mt: 0.5, fontWeight: 900 }}>{capability}</Typography>
              </Box>
            ))}
          </Box>
        </Box>
      </Box>
      <FinalCta onOpenRequest={(requestType) => onOpenRequest(requestType)} />
    </>
  );
}

function DemoVideoSection() {
  const player = useRef<HTMLVideoElement | null>(null);
  const pending = useRef<number | null>(null);
  const loadingMetadata = useRef(false);
  const [position, setPosition] = useState(0);
  const [unavailable, setUnavailable] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [playBlocked, setPlayBlocked] = useState(false);
  const active = [...productTour.chapters].reverse().find(chapter => chapter.start <= position);

  const seek = (start: number) => {
    const video = player.current;
    if (!video || unavailable) return;
    setPosition(start);
    if (video.readyState >= HTMLMediaElement.HAVE_METADATA) {
      video.currentTime = start;
    } else {
      pending.current = start;
      if (!loadingMetadata.current) {
        loadingMetadata.current = true;
        video.load();
      }
    }
  };
  const play = async () => {
    const video = player.current;
    if (!video) return;
    setPlayBlocked(false);
    try {
      if (video.paused) await video.play();
      else video.pause();
    } catch (error) {
      if (!(error instanceof DOMException) || error.name !== 'AbortError') setPlayBlocked(true);
    }
  };

  return (
    <Box sx={{ minWidth: 0 }}>
      <Box sx={{ borderRadius: 1.6, bgcolor: '#151210', overflow: 'hidden' }}>
        <ProductFrameHeader detail="Product walkthrough video" />
        <Box
          component="video"
          ref={player}
          controls
          playsInline
          preload="none"
          poster={productTour.poster}
          aria-label="Trovan full route day product walkthrough video"
          onLoadedMetadata={() => {
            loadingMetadata.current = false;
            if (player.current && pending.current !== null) {
              player.current.currentTime = pending.current;
              pending.current = null;
            }
          }}
          onTimeUpdate={() => {
            if (player.current && pending.current === null) setPosition(player.current.currentTime);
          }}
          onError={() => { pending.current = null; setUnavailable(true); }}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
          sx={{ display: 'block', width: '100%', aspectRatio: '16 / 10', objectFit: 'contain', bgcolor: '#0C0907' }}
        >
          <source src={productTour.source} type="video/mp4" onError={() => setUnavailable(true)} />
          <track kind="captions" src={productTour.captions} srcLang="en" label="English descriptions" />
          Your browser does not support video playback. Read the transcript below.
        </Box>
      </Box>
      <Stack direction="row" flexWrap="wrap" gap={1} sx={{ mt: 1.6 }}>
        <Button variant="contained" onClick={() => void play()} disabled={unavailable} sx={{ minHeight: 44 }}>
          {playing ? 'Pause walkthrough' : 'Play walkthrough'}
        </Button>
        <Button component="a" href="#walkthrough-transcript" sx={{ minHeight: 44 }}>Read the transcript</Button>
      </Stack>
      {unavailable ? (
        <Typography role="status" sx={{ mt: 1 }}>Video unavailable. Read the transcript or explore the workspace screenshots below.</Typography>
      ) : playBlocked ? (
        <Typography role="status" sx={{ mt: 1 }}>Playback did not start. Use the video controls or read the transcript.</Typography>
      ) : null}
      <Typography variant="h2" sx={{ mt: 2, mb: 0.7, fontSize: 19, fontWeight: 700 }}>Walkthrough chapters</Typography>
      <Box component="ul" aria-label="Walkthrough chapters" sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.65, m: 0, p: 0, listStyle: 'none' }}>
        {productTour.chapters.map(chapter => (
          <li key={chapter.start}>
            <Button
              disabled={unavailable}
              variant={active === chapter ? 'contained' : 'outlined'}
              aria-current={active === chapter ? 'true' : undefined}
              onClick={() => seek(chapter.start)}
              sx={{ minHeight: 44 }}
            >
              {Math.floor(chapter.start)}s · {chapter.title}
            </Button>
          </li>
        ))}
      </Box>
    </Box>
  );
}

function DemoPage({ onOpenRequest }: { onOpenRequest: (requestType: RequestType) => void }) {
  return (
    <>
      <HeroLayout
        kicker="Product walkthrough"
        title="Watch a full route day in Trovan."
        body="A silent walkthrough of a sample fleet, from the dispatch desk to customer tracking. No account or route data needed."
        image={productTour.poster}
        imageAlt="Trovan operations dashboard with sample routes"
        primaryCta={BOOK_DEMO_CTA}
        secondaryCta="See pricing"
        secondaryHref="/pricing"
        onPrimary={() => onOpenRequest('Book demo')}
        media={<DemoVideoSection />}
      />
      <section className="buyer-workflow" aria-labelledby="walkthrough-transcript">
        <Typography id="walkthrough-transcript" variant="h2" sx={{ fontSize: { xs: 28, md: 34 }, fontWeight: 700 }}>Walkthrough transcript</Typography>
        <Box component="ol" sx={{ pl: 3, '& li': { mb: 1.1 } }}>
          {productTour.chapters.map(chapter => (
            <li key={chapter.start}><strong>{chapter.title} · {Math.floor(chapter.start)}s:</strong> {chapter.description}</li>
          ))}
        </Box>
      </section>
      <section className="buyer-workflow" aria-labelledby="demo-workspace">
        <div className="buyer-section-title"><h2 id="demo-workspace">Inside the workspace</h2></div>
        <ProductProofTabs />
      </section>
    </>
  );
}

function TestimonialsPage() {
  return (
    <>
      <SimpleHero
        kicker="Scenario proof"
        title="Operator scenarios for route-day problems"
        body="See how a dispatcher, driver and customer use the same stop record at different points in the day. These are illustrative scenarios, not customer testimonials."
      />
      <ScenarioPreview />
    </>
  );
}

function SecurityPage({ onOpenRequest }: { onOpenRequest: (requestType: RequestType) => void }) {
  return (
    <>
      <SimpleHero
        kicker="Security"
        title="Security and control for route operations."
        body="Trovan is built to help delivery teams manage operational data, driver access, customer delivery information, and proof records with clear controls."
      />
      <Box sx={{ py: { xs: 7, md: 9 }, bgcolor: trovanColors.stone[25] }}>
        <Box sx={{ width: sectionWidth, mx: 'auto' }}>
          <SectionHeader
            title="What to review before onboarding"
            body="Review how access and route records are handled. If your fleet has specific identity, hosting or contractual requirements, confirm them with Trovan before onboarding."
          />
          <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: 'repeat(4, 1fr)' }, gap: 1.5 }}>
            {securityControls.map((item) => (
              <Box key={item.title} sx={{ p: 2.2, borderRadius: 1.5, bgcolor: '#FFFFFF', border: `1px solid ${alpha(trovanColors.black[900], 0.1)}` }}>
                <Typography variant="h6" sx={{ fontWeight: 900 }}>{item.title}</Typography>
                <Typography sx={{ mt: 0.8, color: alpha(trovanColors.black[900], 0.68) }}>{item.body}</Typography>
              </Box>
            ))}
          </Box>
          <Box sx={{ mt: 3, display: 'grid', gridTemplateColumns: { xs: '1fr', lg: '0.88fr 1.12fr' }, gap: 2 }}>
            <Box sx={{ p: 2.5, borderRadius: 1.5, bgcolor: '#FFFFFF', border: `1px solid ${alpha(trovanColors.black[900], 0.1)}` }}>
              <Typography variant="h5" sx={{ fontWeight: 900 }}>Controls described plainly</Typography>
              <List>
                {securityControlCopy.map((item) => (
                  <ListItem key={item} disableGutters alignItems="flex-start">
                    <ListItemIcon sx={{ minWidth: 34, pt: 0.35 }}><CheckRoundedIcon sx={{ color: trovanColors.semantic.success }} /></ListItemIcon>
                    <ListItemText primary={item} />
                  </ListItem>
                ))}
              </List>
            </Box>
            <Box sx={{ p: 2.5, borderRadius: 1.5, bgcolor: trovanColors.black[950], color: '#FFF8ED', border: `1px solid ${alpha(trovanColors.copper[200], 0.16)}` }}>
              <Typography sx={{ color: trovanColors.copper[200], fontWeight: 900, fontSize: 13, textTransform: 'uppercase', letterSpacing: 0 }}>
                Need a security review?
              </Typography>
              <Typography variant="h3" sx={{ mt: 1, fontFamily: trovanTypography.brandFontFamily, fontSize: { xs: 34, md: 46 }, lineHeight: 1 }}>
                Send your vendor questionnaire and we will route it to the right person.
              </Typography>
              <Typography sx={{ mt: 1.3, color: alpha('#FFF8ED', 0.68), lineHeight: 1.55 }}>
                Use this path for RBAC questions, audit logs, DPA requests, subprocessors, retention, mobile access controls, webhook handling, and production environment expectations.
              </Typography>
              <Button variant="contained" onClick={() => onOpenRequest('Security review')} sx={{ mt: 2.4 }}>Request security review</Button>
            </Box>
          </Box>
          <Box sx={{ mt: 2, p: 2.5, borderRadius: 1.5, bgcolor: '#FFFFFF', border: `1px solid ${alpha(trovanColors.black[900], 0.1)}` }}>
            <Typography variant="h5" sx={{ fontWeight: 900 }}>Security review topics</Typography>
            <List>
              {[
                'Role-based access control',
                'Audit logs and route-event history',
                'Secure authentication posture',
                'Driver mobile access and session boundaries',
                'Customer tracking privacy and public-link exposure',
                'Data ownership, retention, deletion, DPA, and subprocessors',
                'Incident response contact and support escalation',
              ].map((item) => (
                <ListItem key={item} disableGutters>
                  <ListItemIcon sx={{ minWidth: 34 }}><CheckRoundedIcon sx={{ color: trovanColors.semantic.success }} /></ListItemIcon>
                  <ListItemText primary={item} />
                </ListItem>
              ))}
            </List>
          </Box>
        </Box>
      </Box>
    </>
  );
}

function SimpleHero({ kicker, title, body }: { kicker: string; title: string; body: string }) {
  return (
    <section className="buyer-secondary">
      <div className="buyer-secondary-inner">
        <nav className="buyer-crumb" aria-label="Breadcrumb"><RouterLink to="/">Home</RouterLink><span aria-hidden="true"> / </span><span aria-current="page">{kicker}</span></nav>
        <h1>{title}</h1>
        <p>{body}</p>
      </div>
    </section>
  );
}

function ResourcesPage() {
  return (
    <>
      <SimpleHero kicker="Resources" title="Resources for route audit and rollout planning" body="Find setup guides, download import templates and get help preparing your first route plan." />
      <CardGrid items={resourceCards} />
    </>
  );
}

function DownloadsPage() {
  const downloads = [
    { title: 'Customer Launch Docket', body: 'The complete versioned handoff packet: guide, checklists, runbooks, role matrix, KPI templates, quick references, and import files.', href: '/downloads/trovan-customer-launch-docket-v1.zip', label: 'Download ZIP' },
    { title: 'Launch Docket PDF', body: 'Print-ready customer implementation guide with the seven-day plan, practice-route checklist, escalation matrix, FAQ, and signoff.', href: '/downloads/trovan-customer-launch-docket-v1.pdf', label: 'Download PDF' },
    { title: 'Job import CSV template', body: 'A sanitized route-day template using the supported minimum and common routing-constraint fields.', href: '/downloads/trovan-job-import-template.csv', label: 'Download CSV' },
    { title: 'Implementation roster', body: 'Customer Champion, user, role, driver, vehicle, depot, escalation, and training-completion worksheet.', href: '/downloads/trovan-implementation-roster.csv', label: 'Download CSV' },
    { title: 'Driver Quick Start', body: 'A mobile-friendly one-page reference for route start, arrival, proof, exceptions, messages, and departure.', href: '/downloads/trovan-driver-quick-start-v1.pdf', label: 'Download PDF' },
    { title: 'KPI review template', body: 'Week-one and day-30 measurements for planning time, mileage, late risk, failed deliveries, proof completion, and support demand.', href: '/downloads/trovan-launch-kpi-template.csv', label: 'Download CSV' },
  ];
  return (
    <>
      <SimpleHero kicker="Customer launch docket" title="Everything a customer needs to implement Trovan" body="Download the complete packet or use individual quick-reference files. Academy articles remain the current source of truth." />
      <Box sx={{ py: { xs: 7, md: 9 }, bgcolor: trovanColors.stone[25] }}>
        <Box sx={{ width: sectionWidth, mx: 'auto', display: 'grid', gridTemplateColumns: { xs: '1fr', md: 'repeat(2, 1fr)' }, gap: 2 }}>
          {downloads.map((item) => (
            <Box key={item.title} sx={{ p: 2.4, borderRadius: 1.6, bgcolor: '#FFFFFF', border: `1px solid ${alpha(trovanColors.black[900], 0.1)}` }}>
              <ArticleRoundedIcon sx={{ color: trovanColors.copper[700] }} />
              <Typography variant="h5" sx={{ mt: 1.2, fontWeight: 900 }}>{item.title}</Typography>
              <Typography sx={{ mt: 1, color: alpha(trovanColors.black[900], 0.68) }}>{item.body}</Typography>
              <Button component="a" href={item.href} download variant="contained" sx={{ mt: 2 }}>{item.label}</Button>
            </Box>
          ))}
        </Box>
        <Box sx={{ width: sectionWidth, mx: 'auto', mt: 3 }}>
          <Typography variant="h4" sx={{ fontWeight: 900, mb: 1.5 }}>Additional web resources</Typography>
          <CardGrid items={downloadCards} />
        </Box>
      </Box>
    </>
  );
}

function CardGrid({ items }: { items: Array<{ icon: ElementType; title: string; body: string; href?: string }> }) {
  return (
    <Box sx={{ py: { xs: 7, md: 9 }, bgcolor: trovanColors.stone[25] }}>
      <Box sx={{ width: sectionWidth, mx: 'auto', display: 'grid', gridTemplateColumns: { xs: '1fr', md: 'repeat(2, 1fr)' }, gap: 2 }}>
        {items.map((item) => (
          <Box key={item.title} component={item.href ? RouterLink : 'div'} to={item.href || undefined} sx={{ p: 2.4, borderRadius: 1.6, bgcolor: '#FFFFFF', border: `1px solid ${alpha(trovanColors.black[900], 0.1)}`, color: trovanColors.black[950], textDecoration: 'none' }}>
            <item.icon sx={{ color: trovanColors.copper[700] }} />
            <Typography variant="h5" sx={{ mt: 1.2, fontWeight: 900 }}>{item.title}</Typography>
            <Typography sx={{ mt: 1, color: alpha(trovanColors.black[900], 0.68) }}>{item.body}</Typography>
          </Box>
        ))}
      </Box>
    </Box>
  );
}

function SupportPage({ onOpenRequest }: { onOpenRequest: (requestType: RequestType) => void }) {
  const [query, setQuery] = useState('');
  const normalizedQuery = query.trim().toLowerCase();
  const filteredFaqs = supportFaqs.filter((faq) =>
    !normalizedQuery || `${faq.category} ${faq.question} ${faq.answer}`.toLowerCase().includes(normalizedQuery),
  );
  const filteredTroubleshooting = implementationTroubleshooting.filter((item) =>
    !normalizedQuery || `${item.symptom} ${item.likelyCause} ${item.resolution.join(' ')} ${item.escalateWhen}`.toLowerCase().includes(normalizedQuery),
  );
  return (
    <>
      <SimpleHero kicker="Support" title="Support for access, rollout, and route operations" body="Route your question to access support, implementation, sales, or security review." />
      <Box sx={{ py: { xs: 7, md: 9 }, bgcolor: trovanColors.stone[25] }}>
        <Box sx={{ width: sectionWidth, mx: 'auto', display: 'grid', gridTemplateColumns: { xs: '1fr', md: 'repeat(3, 1fr)' }, gap: 2 }}>
          {supportTopics.map((topic) => (
            <Box key={topic.title} sx={{ p: 2.4, borderRadius: 1.6, bgcolor: '#FFFFFF', border: `1px solid ${alpha(trovanColors.black[900], 0.1)}` }}>
              <topic.icon sx={{ color: trovanColors.copper[700] }} />
              <Typography variant="h5" sx={{ mt: 1.2, fontWeight: 900 }}>{topic.title}</Typography>
              <Typography sx={{ mt: 1, color: alpha(trovanColors.black[900], 0.68) }}>{topic.body}</Typography>
            </Box>
          ))}
        </Box>
        <Box sx={{ width: sectionWidth, mx: 'auto', mt: 3, textAlign: 'center' }}>
          <Button variant="contained" onClick={() => onOpenRequest('Support')}>Request access/support</Button>
        </Box>
        <Box sx={{ width: sectionWidth, mx: 'auto', mt: { xs: 5, md: 7 } }}>
          <SectionHeader kicker="Knowledge base" title="Common questions, answered clearly" body="Search setup, imports, planning, dispatch, driver, proof, tracking, training, billing, and support guidance." />
          <TextField
            fullWidth
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search the Trovan knowledge base"
            inputProps={{ 'aria-label': 'Search the Trovan knowledge base' }}
            sx={{ mb: 2, maxWidth: 720 }}
          />
          <Typography variant="body2" color="text.secondary" sx={{ mb: 1.3 }} aria-live="polite">
            {filteredFaqs.length} {filteredFaqs.length === 1 ? 'answer' : 'answers'} found
          </Typography>
          <Box sx={{ display: 'grid', gap: 1.1 }}>
            {filteredFaqs.map((faq) => (
              <Box key={faq.question} component="details" sx={{ p: 2, borderRadius: 1.4, bgcolor: '#FFFFFF', border: `1px solid ${alpha(trovanColors.black[900], 0.1)}`, '& summary': { cursor: 'pointer', fontWeight: 900 } }}>
                <Box component="summary">
                  <Typography component="span" sx={{ color: trovanColors.copper[700], fontWeight: 900, mr: 1 }}>{faq.category}</Typography>
                  <Typography component="span" sx={{ fontWeight: 900 }}>{faq.question}</Typography>
                </Box>
                <Typography sx={{ mt: 1.2, color: alpha(trovanColors.black[900], 0.72), lineHeight: 1.65 }}>{faq.answer}</Typography>
              </Box>
            ))}
            {filteredFaqs.length === 0 ? (
              <Alert severity="info">No matching answer yet. Send the question through support so it can be added to the knowledge base.</Alert>
            ) : null}
          </Box>
          {filteredTroubleshooting.length ? (
            <Box sx={{ mt: { xs: 4, md: 5 } }}>
              <SectionHeader kicker="Troubleshooting" title="Start with what went wrong" body="Use the checks in order. Each path says when the customer can fix it and when support needs the record and request IDs." />
              <Box sx={{ display: 'grid', gap: 1.1 }}>
                {filteredTroubleshooting.map((item) => (
                  <Box key={item.symptom} component="details" sx={{ p: 2, borderRadius: 1.4, bgcolor: '#FFFFFF', border: `1px solid ${alpha(trovanColors.black[900], 0.1)}`, '& summary': { cursor: 'pointer', fontWeight: 900 } }}>
                    <Box component="summary"><Typography component="span" sx={{ fontWeight: 900 }}>{item.symptom}</Typography></Box>
                    <Typography sx={{ mt: 1.2 }}><strong>Likely cause:</strong> {item.likelyCause}</Typography>
                    <Box component="ol" sx={{ pl: 2.5, '& li': { mb: 0.6 } }}>
                      {item.resolution.map((step) => <li key={step}><Typography sx={{ color: alpha(trovanColors.black[900], 0.72) }}>{step}</Typography></li>)}
                    </Box>
                    <Alert severity="info"><strong>Escalate when:</strong> {item.escalateWhen}</Alert>
                  </Box>
                ))}
              </Box>
            </Box>
          ) : null}
        </Box>
      </Box>
    </>
  );
}

function CompanyPage({ onOpenRequest }: { onOpenRequest: (requestType: RequestType) => void }) {
  return (
    <>
      <SimpleHero kicker="About Trovan" title="Built for the route day operators actually run" body="Trovan is a founder-led route planning and dispatch product for delivery teams that need one place to plan the day, run the day, and prove every stop." />
      <Box sx={{ py: { xs: 7, md: 9 }, bgcolor: trovanColors.stone[0] }}>
        <Box sx={{ width: sectionWidth, mx: 'auto', display: 'grid', gridTemplateColumns: { xs: '1fr', md: '0.85fr 1.15fr' }, gap: 4 }}>
          <Box>
            <Typography variant="h2" sx={{ fontFamily: trovanTypography.brandFontFamily, fontSize: { xs: 38, md: 54 }, lineHeight: 1 }}>Why Trovan exists</Typography>
            <Typography sx={{ mt: 1.5, color: alpha(trovanColors.black[900], 0.68), fontSize: 18 }}>
              Delivery teams should not need spreadsheets, text threads, paper notes, and end-of-day guesswork to understand what happened on the road. Start with a conversation about a typical day. You don’t need to set up a fleet or share customer addresses to explore a pilot.
            </Typography>
            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.2} sx={{ mt: 3 }}>
              <Button variant="contained" onClick={() => onOpenRequest('Book demo')}>{BOOK_DEMO_CTA}</Button>
              <Button variant="outlined" onClick={() => onOpenRequest('Route audit')}>{ROUTE_AUDIT_CTA}</Button>
            </Stack>
          </Box>
          <Box sx={{ display: 'grid', gap: 1.3 }}>
            {missionGoals.map((item) => (
              <Box key={item.title} sx={{ p: 2, borderRadius: 1.4, bgcolor: '#FFFFFF', border: `1px solid ${alpha(trovanColors.black[900], 0.1)}` }}>
                <Typography variant="h6" sx={{ fontWeight: 900 }}>{item.title}</Typography>
                <Typography sx={{ mt: 0.7, color: alpha(trovanColors.black[900], 0.68) }}>{item.body}</Typography>
              </Box>
            ))}
          </Box>
        </Box>
      </Box>
    </>
  );
}

function MissionPage() {
  return (
    <>
      <SimpleHero kicker="Mission" title="Trovan exists to make route days easier to run and easier to prove." body="Delivery teams should not need spreadsheets, text threads, paper notes, and end-of-day guesswork to understand what happened on the road." />
      <Box sx={{ py: { xs: 7, md: 9 }, bgcolor: trovanColors.stone[25] }}>
        <Box sx={{ width: sectionWidth, mx: 'auto', display: 'grid', gridTemplateColumns: { xs: '1fr', md: 'repeat(4, 1fr)' }, gap: 1.5 }}>
          {missionGoals.map((goal) => (
            <Box key={goal.title} sx={{ p: 2, borderRadius: 1.5, bgcolor: '#FFFFFF', border: `1px solid ${alpha(trovanColors.black[900], 0.1)}` }}>
              <Typography variant="h6" sx={{ fontWeight: 900 }}>{goal.title}</Typography>
              <Typography sx={{ mt: 0.8, color: alpha(trovanColors.black[900], 0.68) }}>{goal.body}</Typography>
            </Box>
          ))}
        </Box>
      </Box>
    </>
  );
}

function CareersPage({ onOpenRequest }: { onOpenRequest: (requestType: RequestType) => void }) {
  return (
    <>
      <SimpleHero kicker="Careers" title="Careers at Trovan" body="Open roles are coming later. For now, Trovan is collecting thoughtful general interest from people who care about route operations." />
      <Box sx={{ py: { xs: 7, md: 9 }, bgcolor: trovanColors.stone[25] }}>
        <Box sx={{ width: 'min(850px, calc(100% - 32px))', mx: 'auto', textAlign: 'center' }}>
          <Typography variant="h3" sx={{ fontFamily: trovanTypography.brandFontFamily, fontSize: { xs: 34, md: 46 }, lineHeight: 1 }}>
            No open jobs are posted yet
          </Typography>
          <Typography sx={{ mt: 1.4, color: alpha(trovanColors.black[900], 0.68), fontSize: 18 }}>
            If you have strong experience in delivery operations, dispatch software, mapping, routing, or customer implementation, send a general note.
          </Typography>
          <Button variant="contained" onClick={() => onOpenRequest('Careers')} sx={{ mt: 3 }}>Send general interest</Button>
        </Box>
      </Box>
    </>
  );
}

function LegalPage({ kind, onCookiePreferences, onOpenRequest }: { kind: keyof typeof legalPages; onCookiePreferences: () => void; onOpenRequest?: (type: RequestType) => void }) {
  const page = legalPages[kind];
  return (
    <>
      <SimpleHero kicker="Legal" title={page.heading} body={page.body} />
      <Box sx={{ py: { xs: 7, md: 9 }, bgcolor: trovanColors.stone[25] }}>
        <Box sx={{ width: 'min(920px, calc(100% - 32px))', mx: 'auto', display: 'grid', gap: 1.5 }}>
          {onOpenRequest && (kind === 'rights' || kind === 'accessibility') ? (
            <Button variant="contained" onClick={() => onOpenRequest(kind === 'rights' ? 'Privacy Rights Request' : 'Support')} sx={{ justifySelf: 'start', mb: 1 }}>
              {kind === 'rights' ? 'Make a privacy request' : 'Report an accessibility barrier'}
            </Button>
          ) : null}
          {kind === 'privacy' && (
            <Button component={RouterLink} to="/legal/exercise-rights" variant="outlined" sx={{ justifySelf: 'start', mb: 1 }}>
              Make a privacy request
            </Button>
          )}
          {page.sections.map(([title, body]) => (
            <Box key={title} sx={{ p: 2.4, borderRadius: 1.5, bgcolor: '#FFFFFF', border: `1px solid ${alpha(trovanColors.black[900], 0.1)}` }}>
              <Typography variant="h5" sx={{ fontWeight: 900 }}>{title}</Typography>
              <Typography sx={{ mt: 1, color: alpha(trovanColors.black[900], 0.68) }}>{body}</Typography>
            </Box>
          ))}
          {kind === 'cookies' ? (
            <Button variant="contained" startIcon={<CookieRoundedIcon />} onClick={onCookiePreferences} sx={{ justifySelf: 'start', mt: 1 }}>
              Cookie preferences
            </Button>
          ) : null}
        </Box>
      </Box>
    </>
  );
}

function renderPage({
  pathname,
  onOpenRequest,
  onCookiePreferences,
}: {
  pathname: string;
  onOpenRequest: (requestType: RequestType, inputs?: AuditInputs, notes?: string) => void;
  onCookiePreferences: () => void;
}) {
  if (pathname === '/') return <HomePage onOpenRequest={onOpenRequest} />;
  if (pathname === '/platform') return <PlatformPage onOpenRequest={(requestType) => onOpenRequest(requestType)} />;
  if (getWorkflowByPath(pathname)) return <WorkflowPageView onOpenRequest={(requestType) => onOpenRequest(requestType)} />;
  if (pathname === '/demo') return <DemoPage onOpenRequest={(requestType) => onOpenRequest(requestType)} />;
  if (pathname === '/pricing') return <><PricingSection onOpenRequest={onOpenRequest} titleComponent="h1" /><FinalCta onOpenRequest={(requestType) => onOpenRequest(requestType)} title="Talk through the right package" /></>;
  if (pathname === '/testimonials') return <TestimonialsPage />;
  if (pathname === '/security') return <SecurityPage onOpenRequest={(requestType) => onOpenRequest(requestType)} />;
  if (pathname === '/accessibility') return <LegalPage kind="accessibility" onCookiePreferences={onCookiePreferences} onOpenRequest={onOpenRequest} />;
  if (pathname === '/resources') return <ResourcesPage />;
  if (pathname === '/resources/downloads') return <DownloadsPage />;
  if (pathname === '/support') return <SupportPage onOpenRequest={(requestType) => onOpenRequest(requestType)} />;
  if (pathname === '/company') return <CompanyPage onOpenRequest={(requestType) => onOpenRequest(requestType)} />;
  if (pathname === '/mission') return <MissionPage />;
  if (pathname === '/careers') return <CareersPage onOpenRequest={(requestType) => onOpenRequest(requestType)} />;
  if (pathname === '/legal/privacy') return <LegalPage kind="privacy" onCookiePreferences={onCookiePreferences} />;
  if (pathname === '/legal/terms') return <LegalPage kind="terms" onCookiePreferences={onCookiePreferences} />;
  if (pathname === '/legal/cookies') return <LegalPage kind="cookies" onCookiePreferences={onCookiePreferences} />;
  if (pathname === '/legal/exercise-rights') return <LegalPage kind="rights" onCookiePreferences={onCookiePreferences} onOpenRequest={onOpenRequest} />;
  return <HomePage onOpenRequest={onOpenRequest} />;
}

export default function PublicSite() {
  const location = useLocation();
  const pathname = normalizePathname(location.pathname);
  const [requestOpen, setRequestOpen] = useState(false);
  const [cookiePreferencesOpen, setCookiePreferencesOpen] = useState(false);
  const [requestDefaults, setRequestDefaults] = useState<RequestModalDefaults>({
    requestType: 'Route audit',
  });

  useEffect(() => {
    const seo = getPageSeo(pathname);
    document.title = seo.title;
    updatePublicSeoMetadata(pathname, seo.title, seo.description);
    window.scrollTo(0, 0);
  }, [pathname]);

  const openRequest = (requestType: RequestType, inputs?: AuditInputs, notes?: string) => {
    setRequestDefaults({
      requestType,
      fleetSize: inputs?.fleetSize,
      notes: notes ?? (inputs ? buildAuditNotes(inputs) : ''),
    });
    setRequestOpen(true);
  };

  return (
    <MarketingShell
      onOpenRequest={openRequest}
      onCookiePreferences={() => setCookiePreferencesOpen(true)}
    >
      {renderPage({
        pathname,
        onOpenRequest: openRequest,
        onCookiePreferences: () => setCookiePreferencesOpen(true),
      })}
      <RequestModal open={requestOpen} defaults={requestDefaults} onClose={() => setRequestOpen(false)} />
      <CookiePreferencesModal open={cookiePreferencesOpen} onClose={() => setCookiePreferencesOpen(false)} />
    </MarketingShell>
  );
}
