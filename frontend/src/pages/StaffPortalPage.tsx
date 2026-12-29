import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import {
  Alert, Box, Button, Chip, CircularProgress, Dialog, DialogActions, DialogContent,
  DialogTitle, Divider, MenuItem, Stack, TextField, Typography,
} from '@mui/material';
import { ApiError } from '../services/apiClient';
import RouteStopStatusSummary from '../components/dispatch/RouteStopStatusSummary';
import { trovanBrandAssets, trovanTypography } from '../theme/designTokens';
import StaffMarketingPage from '../staff/StaffMarketingPage';
import StaffRevenueOverviewPage from '../staff/StaffRevenueOverview';
import StaffEvaluationControls from '../staff/StaffEvaluationControls';
import StaffPilotTermsControls from '../staff/StaffPilotTermsControls';
import { StaffSupportWorkspaceNavigation, StaffSupportWorkspaceScope } from '../staff/StaffSupportWorkspaceNavigation';
import {
  billingLabel, changeStaffServiceAccess, getStaffOrganization, listStaffOrganizations,
  type StaffOrganization, type StaffOrganizationPage,
} from '../services/staffOrganizations';
import { startStaffSupportSession, type StaffSupportHandle, type SupportActivity, type SupportContact, type SupportCustomers, type SupportDrivers, type SupportExceptions, type SupportJobs, type SupportProfile, type SupportRouteDetail, type SupportRoutes, type SupportVehicles } from '../services/staffSupport';

const supportUiEnabled = import.meta.env.VITE_STAFF_SUPPORT_UI_ENABLED === 'true';
const supportWritesUiEnabled = supportUiEnabled && import.meta.env.VITE_STAFF_SUPPORT_WRITES_UI_ENABLED === 'true';
const supportWorkspaceFixture = import.meta.env.DEV && supportWritesUiEnabled &&
  import.meta.env.VITE_STAFF_WORKSPACE_FIXTURE === 'true' &&
  import.meta.env.VITE_REST_API_URL === 'https://api.example.invalid' &&
  typeof window !== 'undefined' && window.location.hostname === '127.0.0.1';
const supportNavButtonSx = {
  '&[aria-disabled="true"]': { opacity: .6, pointerEvents: 'none' },
  textTransform: 'none', color: '#286847', borderColor: '#9BB3A3',
  '&.MuiButton-contained': { bgcolor: '#286847', color: '#fff', boxShadow: 'none' },
  '&.MuiButton-contained:hover': { bgcolor: '#20583B', boxShadow: 'none' },
  '&.MuiButton-outlined:hover': { borderColor: '#286847', bgcolor: '#EDF5EF' },
} as const;
const supportActionButtonSx = { color: '#286847', textTransform: 'none' } as const;
const supportFieldSx = {
  '& .MuiInputLabel-root.Mui-focused': { color: '#286847' },
  '& .MuiOutlinedInput-root.Mui-focused .MuiOutlinedInput-notchedOutline': { borderColor: '#286847' },
} as const;

type SupportOverview = {
  routes: SupportRoutes;
  jobs: SupportJobs;
  exceptions: SupportExceptions;
  loadedAt: string;
};

const formatTime = (value?: string | null) => value
  ? new Date(value).toLocaleString() : 'Not available';
const supportExceptionLabels = {
  STOP_FAILED: 'Stop failed',
  STOP_RESCHEDULED: 'Stop rescheduled',
  COMPLETION_LOCATION_VARIANCE: 'Completion location variance',
  OTHER: 'Other route exception',
} as const;
const supportActivityLabels: Record<string, string> = {
  'support_session.start': 'Support session started',
  'support_session.read_organization_profile': 'Organization profile viewed',
  'support_session.read_recent_jobs': 'Jobs viewed',
  'support_session.read_recent_customers': 'Customers viewed',
  'support_session.read_customer_contact': 'Customer contact viewed',
  'support_session.read_recent_routes': 'Routes viewed',
  'support_session.read_unresolved_exceptions': 'Exceptions viewed',
  'support_session.read_recent_drivers': 'Drivers viewed',
  'support_session.read_recent_vehicles': 'Vehicles viewed',
  'support_session.read_route_detail': 'Route detail viewed',
  'support_customer.correct_contact': 'Customer contact corrected',
  'support_customer.rename': 'Customer name corrected',
  'support_job.correct_customer_name': 'Job label corrected',
  'support_route.assign_initial_driver': 'Initial route driver assigned',
  'support_exception.acknowledge': 'Exception acknowledged',
};

function failureCopy(error: unknown) {
  if (error instanceof ApiError && error.status === 403) return 'This account is not approved for Trovan staff access.';
  if (error instanceof ApiError && error.status === 409) return 'The record or service state changed. Refresh and review it again.';
  return error instanceof Error ? error.message : 'The request could not be completed.';
}

function StaffSupportPanel({ organization }: { organization: StaffOrganization }) {
  const [activeSection, setActiveSection] = useState<'overview' | 'activity' | 'routes' | 'exceptions' | 'jobs' | 'customers' | 'roster'>('overview');
  const [rosterView, setRosterView] = useState<'drivers' | 'vehicles'>('drivers');
  const [reason, setReason] = useState('');
  const [ticket, setTicket] = useState('');
  const [workspaceContext, setWorkspaceContext] = useState<{ reason: string; ticket: string } | null>(null);
  const [session, setSession] = useState<StaffSupportHandle | null>(null);
  const [, refreshExpiry] = useReducer((version: number) => version + 1, 0);
  const [profile, setProfile] = useState<SupportProfile | null>(null);
  const [overview, setOverview] = useState<SupportOverview | null>(null);
  const [activity, setActivity] = useState<SupportActivity | null>(null);
  const [jobs, setJobs] = useState<SupportJobs | null>(null);
  const [customers, setCustomers] = useState<SupportCustomers | null>(null);
  const [routes, setRoutes] = useState<SupportRoutes | null>(null);
  const [exceptions, setExceptions] = useState<SupportExceptions | null>(null);
  const [drivers, setDrivers] = useState<SupportDrivers | null>(null);
  const [vehicles, setVehicles] = useState<SupportVehicles | null>(null);
  const [routeDetail, setRouteDetail] = useState<SupportRouteDetail | null>(null);
  const [correction, setCorrection] = useState<{ id: string; expectedName: string; name: string } | null>(null);
  const [contactCorrection, setContactCorrection] = useState<{ id: string; customerName: string;
    expectedEmail: string | null; expectedPhone: string | null; email: string; phone: string } | null>(null);
  const [jobCorrection, setJobCorrection] = useState<{ id: string; expectedRevision: number;
    expectedCustomerName: string; customerName: string } | null>(null);
  const [exceptionAcknowledgement, setExceptionAcknowledgement] = useState<SupportExceptions['exceptions'][number] | null>(null);
  const [driverAssignment, setDriverAssignment] = useState<{ routeId: string; expectedUpdatedAt: string;
    vehicleId: string; driverId: string } | null>(null);
  const [assignmentDrivers, setAssignmentDrivers] = useState<SupportDrivers | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reading, setReading] = useState(false);
  const [closing, setClosing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const activeRef = useRef<StaffSupportHandle | null>(null);
  const pendingReadRef = useRef<StaffSupportHandle | null>(null);
  const mountedRef = useRef(false);
  const pageGeneration = useRef(0);

  const clearSessionView = useCallback(() => {
    activeRef.current = null;
    if (pendingReadRef.current) {
      pendingReadRef.current = null;
      setReading(false);
      setBusy(false);
    }
    setSession(null);
    setWorkspaceContext(null);
    setProfile(null);
    setOverview(null);
    setActivity(null);
    setJobs(null);
    setCustomers(null);
    setRoutes(null);
    setExceptions(null);
    setDrivers(null);
    setVehicles(null);
    setRouteDetail(null);
    setCorrection(null);
    setContactCorrection(null);
    setJobCorrection(null);
    setExceptionAcknowledgement(null);
    setDriverAssignment(null);
    setAssignmentDrivers(null);
    setNotice(null);
    setActiveSection('overview');
    setRosterView('drivers');
  }, []);

  const beginRead = (active: StaffSupportHandle) => {
    pendingReadRef.current = active;
    setReading(true);
    setBusy(true);
  };

  const finishRead = (active: StaffSupportHandle) => {
    // Ending a session may already have started a separate revocation request.
    // A late read must not clear its pending state or reopen the view.
    if (!mountedRef.current || pendingReadRef.current !== active) return;
    pendingReadRef.current = null;
    setReading(false);
    setBusy(false);
  };

  useEffect(() => {
    mountedRef.current = true;
    const onPageHide = () => {
      // When traversing browser history, do not preserve protected views or
      // let an in-flight start display data on a restored document.
      pageGeneration.current += 1;
      const active = activeRef.current;
      setReason('');
      setTicket('');
      clearSessionView();
      if (active) void active.end().catch(() => undefined);
    };
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      mountedRef.current = false;
      pageGeneration.current += 1;
      const active = activeRef.current;
      activeRef.current = null;
      if (active) void active.end().catch(() => undefined);
    };
  }, [clearSessionView]);

  useEffect(() => {
    if (!session) {
      setActivity(null);
      setOverview(null);
    }
  }, [session]);

  useEffect(() => {
    if (!session) return;
    let checking = false;
    const close = (message: string) => {
      if (!mountedRef.current || activeRef.current !== session) return;
      clearSessionView();
      setError(message);
      void session.end().catch(() => undefined);
    };
    const checkExpiry = () => {
      if (session.isActive()) return true;
      close('The support session expired. Start a new documented session to continue.');
      return false;
    };
    const timer = window.setInterval(checkExpiry, 1000);
    const verify = async () => {
      if (activeRef.current !== session || !checkExpiry() || checking) return;
      checking = true;
      const previousExpiry = session.expiresAt;
      try {
        await session.checkAvailability();
        if (activeRef.current === session && session.expiresAt !== previousExpiry) refreshExpiry();
      } catch {
        close('Support access could not be confirmed. Start a new documented session to continue.');
      } finally { checking = false; }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void verify();
    };
    const availabilityTimer = window.setInterval(onVisibility, 20_000);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(timer);
      window.clearInterval(availabilityTimer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [session, clearSessionView]);

  const start = async () => {
    if (busy || reason.trim().length < 10 || reason.trim().length > 500 || ticket.trim().length > 128) return;
    const generation = pageGeneration.current;
    const current = () => mountedRef.current && pageGeneration.current === generation;
    setBusy(true);
    setError(null);
    let opened: StaffSupportHandle | null = null;
    try {
      opened = await startStaffSupportSession(organization.id, reason, ticket);
      if (!current()) {
        void opened.end().catch(() => undefined);
        return;
      }
      // Let pagehide/unmount revoke a granted session even while its first
      // read is pending. Do not expose the workspace until the profile matches.
      activeRef.current = opened;
      const result = await opened.readProfile();
      if (!current() || activeRef.current !== opened) return;
      if (supportWorkspaceFixture) setWorkspaceContext({ reason: reason.trim(), ticket: ticket.trim() });
      setSession(opened);
      setProfile(result);
      setOverview(null);
      setActivity(null);
      setJobs(null);
      setCustomers(null);
      setRoutes(null);
      setExceptions(null);
      setDrivers(null);
      setVehicles(null);
      setActiveSection('overview');
      setRosterView('drivers');
      setReason('');
      setTicket('');
    } catch (cause) {
      if (opened) {
        if (activeRef.current === opened) activeRef.current = null;
        void opened.end().catch(() => undefined);
      }
      if (current()) setError(failureCopy(cause));
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const end = async () => {
    if (busy && !reading) return;
    const active = activeRef.current;
    clearSessionView();
    if (!active) return;
    setBusy(true);
    setClosing(true);
    setError(null);
    try { await active.end(); }
    catch (cause) { if (mountedRef.current) setError(`The local capability was discarded, but server revocation could not be confirmed. ${failureCopy(cause)}`); }
    finally { if (mountedRef.current) { setClosing(false); setBusy(false); } }
  };

  const load = async (kind: 'overview' | 'activity' | 'jobs' | 'customers' | 'routes' | 'exceptions' | 'drivers' | 'vehicles') => {
    const active = activeRef.current;
    // Keep focus inside the dialog while a read is pending. Native disabled
    // moves focus to the document, where Escape cannot reach the dialog.
    if (!active || busy) return;
    setActiveSection(kind === 'drivers' || kind === 'vehicles' ? 'roster' : kind);
    if (kind === 'drivers' || kind === 'vehicles') setRosterView(kind);
    beginRead(active);
    setError(null);
    if (kind === 'overview') setOverview(null);
    else if (kind === 'activity') setActivity(null);
    else if (kind === 'jobs') setJobs(null);
    else if (kind === 'customers') setCustomers(null);
    else if (kind === 'routes') { setRoutes(null); setRouteDetail(null); }
    else if (kind === 'exceptions') setExceptions(null);
    else {
      // The two roster tabs share a section, never a previous result.
      setDrivers(null);
      setVehicles(null);
    }
    try {
      if (kind === 'overview') {
        // These are three existing, independently audited support reads. Do
        // not show a partial snapshot or reinterpret a capped page as a total.
        const recentRoutes = await active.readRoutes();
        if (!active.isActive() || activeRef.current !== active) throw new Error('Support session is no longer active.');
        const recentJobs = await active.readJobs();
        if (!active.isActive() || activeRef.current !== active) throw new Error('Support session is no longer active.');
        const unresolvedExceptions = await active.readExceptions();
        if (!active.isActive() || activeRef.current !== active) throw new Error('Support session is no longer active.');
        if (mountedRef.current && activeRef.current === active) setOverview({
          routes: recentRoutes, jobs: recentJobs, exceptions: unresolvedExceptions,
          loadedAt: new Date().toISOString(),
        });
      } else if (kind === 'activity') {
        const result = await active.readActivity();
        if (mountedRef.current && activeRef.current === active) setActivity(result);
      } else if (kind === 'jobs') {
        const result = await active.readJobs();
        if (mountedRef.current && activeRef.current === active) setJobs(result);
      } else if (kind === 'customers') {
        const result = await active.readCustomers();
        if (mountedRef.current && activeRef.current === active) setCustomers(result);
      } else if (kind === 'routes') {
        const result = await active.readRoutes();
        if (mountedRef.current && activeRef.current === active) setRoutes(result);
      } else if (kind === 'exceptions') {
        const result = await active.readExceptions();
        if (mountedRef.current && activeRef.current === active) setExceptions(result);
      } else if (kind === 'drivers') {
        const result = await active.readDrivers();
        if (mountedRef.current && activeRef.current === active) setDrivers(result);
      } else {
        const result = await active.readVehicles();
        if (mountedRef.current && activeRef.current === active) setVehicles(result);
      }
    } catch (cause) {
      if (activeRef.current !== active) return;
      if (mountedRef.current) setError(kind === 'overview'
        ? `Operational snapshot could not be loaded. No partial figures are shown. ${failureCopy(cause)}`
        : failureCopy(cause));
      if (!active.isActive()) {
        clearSessionView();
        void active.end().catch(() => undefined);
      }
    } finally { finishRead(active); }
  };

  const loadNext = async (kind: 'activity' | 'jobs' | 'customers' | 'routes' | 'exceptions' | 'drivers' | 'vehicles') => {
    const active = activeRef.current;
    const current = kind === 'activity' ? activity : kind === 'jobs' ? jobs : kind === 'customers' ? customers :
      kind === 'routes' ? routes : kind === 'exceptions' ? exceptions : kind === 'drivers' ? drivers : vehicles;
    const after = current?.nextCursor;
    if (!active || !after || busy) return;
    beginRead(active);
    setError(null);
    try {
      if (kind === 'activity' && activity) {
        const result = await active.readActivity(after);
        if (mountedRef.current && activeRef.current === active) {
          const seen = new Set(activity.activity.map((entry) => entry.id));
          setActivity({ ...result, activity: [...activity.activity,
            ...result.activity.filter((entry) => !seen.has(entry.id))] });
        }
      } else if (kind === 'jobs' && jobs) {
        const result = await active.readJobs(after);
        if (mountedRef.current && activeRef.current === active) {
          const seen = new Set(jobs.jobs.map((job) => job.id));
          setJobs({ ...result, jobs: [...jobs.jobs, ...result.jobs.filter((job) => !seen.has(job.id))] });
        }
      } else if (kind === 'customers' && customers) {
        const result = await active.readCustomers(after);
        if (mountedRef.current && activeRef.current === active) {
          const seen = new Set(customers.customers.map((customer) => customer.id));
          setCustomers({ ...result, customers: [...customers.customers,
            ...result.customers.filter((customer) => !seen.has(customer.id))] });
        }
      } else if (kind === 'routes' && routes) {
        const result = await active.readRoutes(after);
        if (mountedRef.current && activeRef.current === active) {
          const seen = new Set(routes.routes.map((route) => route.id));
          setRoutes({ ...result, routes: [...routes.routes, ...result.routes.filter((route) => !seen.has(route.id))] });
        }
      } else if (kind === 'exceptions' && exceptions) {
        const result = await active.readExceptions(after);
        if (mountedRef.current && activeRef.current === active) {
          const seen = new Set(exceptions.exceptions.map((item) => item.id));
          setExceptions({ ...result, exceptions: [...exceptions.exceptions,
            ...result.exceptions.filter((item) => !seen.has(item.id))] });
        }
      } else if (kind === 'drivers' && drivers) {
        const result = await active.readDrivers(after);
        if (mountedRef.current && activeRef.current === active) {
          const seen = new Set(drivers.drivers.map((driver) => driver.id));
          setDrivers({ ...result, drivers: [...drivers.drivers,
            ...result.drivers.filter((driver) => !seen.has(driver.id))] });
        }
      } else if (kind === 'vehicles' && vehicles) {
        const result = await active.readVehicles(after);
        if (mountedRef.current && activeRef.current === active) {
          const seen = new Set(vehicles.vehicles.map((vehicle) => vehicle.id));
          setVehicles({ ...result, vehicles: [...vehicles.vehicles,
            ...result.vehicles.filter((vehicle) => !seen.has(vehicle.id))] });
        }
      }
    } catch (cause) {
      if (activeRef.current !== active) return;
      if (mountedRef.current) setError(`The next ${kind} page could not be loaded. ${failureCopy(cause)}`);
      if (!active.isActive()) {
        clearSessionView();
        void active.end().catch(() => undefined);
      }
    } finally { finishRead(active); }
  };

  const loadRouteDetail = async (routeId: string) => {
    const active = activeRef.current;
    if (!active || busy) return;
    beginRead(active);
    setError(null);
    setRouteDetail(null);
    try {
      const result = await active.readRouteDetail(routeId);
      if (mountedRef.current && activeRef.current === active) setRouteDetail(result);
    } catch (cause) {
      if (activeRef.current !== active) return;
      if (mountedRef.current) setError(failureCopy(cause));
      if (!active.isActive()) {
        clearSessionView();
        void active.end().catch(() => undefined);
      }
    } finally { finishRead(active); }
  };

  const submitCorrection = async () => {
    const active = activeRef.current;
    const proposed = correction?.name.trim();
    if (!active || !correction || busy || !proposed || proposed === correction.expectedName ||
      proposed.length > 200) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const changed = await active.renameCustomer(correction.id, correction.expectedName, proposed);
      const fresh = await active.readCustomers();
      if (changed.id !== correction.id || changed.name !== proposed ||
        !fresh.customers.some((customer) => customer.id === correction.id && customer.name === proposed)) {
        throw new Error('Fresh customer data did not confirm the correction.');
      }
      if (mountedRef.current && activeRef.current === active) {
        setCustomers(fresh);
        setNotice('Customer name correction was saved and verified.');
      }
    } catch (cause) {
      if (activeRef.current !== active) return;
      if (mountedRef.current) {
        setCustomers(null);
        setError(`Name correction could not be confirmed. ${failureCopy(cause)}`);
      }
      if (!active.isActive()) {
        clearSessionView();
        void active.end().catch(() => undefined);
      }
    } finally {
      if (mountedRef.current) {
        setCorrection(null);
        setBusy(false);
      }
    }
  };

  const openContactCorrection = async (customer: { id: string; name: string }) => {
    const active = activeRef.current;
    if (!active || busy) return;
    beginRead(active);
    setError(null);
    setNotice(null);
    try {
      const current = await active.readCustomerContact(customer.id);
      if (mountedRef.current && activeRef.current === active) {
        setContactCorrection({ id: customer.id, customerName: current.name,
          expectedEmail: current.email, expectedPhone: current.phone,
          email: current.email ?? '', phone: current.phone ?? '' });
      }
    } catch (cause) {
      if (activeRef.current !== active) return;
      if (mountedRef.current) setError(`Customer contact could not be loaded. ${failureCopy(cause)}`);
      if (!active.isActive()) {
        clearSessionView();
        void active.end().catch(() => undefined);
      }
    } finally { finishRead(active); }
  };

  const submitContactCorrection = async () => {
    const active = activeRef.current;
    const current = contactCorrection;
    if (!active || !current || busy) return;
    const proposed = { email: current.email.trim() || null, phone: current.phone.trim() || null };
    const expected = { email: current.expectedEmail, phone: current.expectedPhone };
    if (proposed.email === expected.email && proposed.phone === expected.phone) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const changed = await active.correctCustomerContact(current.id, expected, proposed);
      const fresh: SupportContact = await active.readCustomerContact(current.id);
      if (changed.id !== current.id || fresh.id !== current.id ||
        fresh.email !== proposed.email || fresh.phone !== proposed.phone) {
        throw new Error('Fresh customer contact did not confirm the correction.');
      }
      if (mountedRef.current && activeRef.current === active) {
        setNotice('Customer contact correction was saved and verified.');
      }
    } catch (cause) {
      if (activeRef.current !== active) return;
      if (mountedRef.current) setError(`Contact correction could not be confirmed. ${failureCopy(cause)}`);
      if (!active.isActive()) {
        clearSessionView();
        void active.end().catch(() => undefined);
      }
    } finally {
      if (mountedRef.current) {
        setContactCorrection(null);
        setBusy(false);
      }
    }
  };

  const submitJobCorrection = async () => {
    const active = activeRef.current;
    const proposed = jobCorrection?.customerName.trim();
    if (!active || !jobCorrection || busy || !proposed ||
      proposed === jobCorrection.expectedCustomerName || proposed.length > 200) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const changed = await active.renameJobCustomer(jobCorrection.id, jobCorrection.expectedRevision,
        jobCorrection.expectedCustomerName, proposed);
      const fresh = await active.readJobs();
      if (!fresh.jobs.some((job) => job.id === changed.id && job.customerName === proposed &&
        job.revision === changed.revision)) {
        throw new Error('Fresh job data did not confirm the correction.');
      }
      if (mountedRef.current && activeRef.current === active) {
        setJobs(fresh);
        setNotice('Job label correction was saved and verified.');
      }
    } catch (cause) {
      if (activeRef.current !== active) return;
      if (mountedRef.current) {
        setJobs(null);
        setError(`Job label correction could not be confirmed. ${failureCopy(cause)}`);
      }
      if (!active.isActive()) {
        clearSessionView();
        void active.end().catch(() => undefined);
      }
    } finally {
      if (mountedRef.current) {
        setJobCorrection(null);
        setBusy(false);
      }
    }
  };

  const submitExceptionAcknowledgement = async () => {
    const active = activeRef.current;
    const current = exceptionAcknowledgement;
    if (!active || !current || busy || current.status !== 'OPEN' || !current.routeId) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    setExceptions(null);
    try {
      const changed = await active.acknowledgeException(current.id, current.revision);
      const fresh = await active.readExceptions();
      if (!fresh.exceptions.some((item) => item.id === current.id &&
        item.status === 'ACKNOWLEDGED' && item.revision === changed.revision)) {
        throw new Error('Fresh exception data did not confirm the acknowledgement.');
      }
      if (mountedRef.current && activeRef.current === active) {
        setExceptions(fresh);
        setNotice('Exception acknowledgement was saved and verified. The exception is not resolved.');
      }
    } catch (cause) {
      if (activeRef.current !== active) return;
      if (mountedRef.current) {
        setExceptions(null);
        setError(`Exception acknowledgement could not be confirmed. ${failureCopy(cause)}`);
      }
      if (!active.isActive()) {
        clearSessionView();
        void active.end().catch(() => undefined);
      }
    } finally {
      if (mountedRef.current) {
        setExceptionAcknowledgement(null);
        setBusy(false);
      }
    }
  };

  const openDriverAssignment = async () => {
    const active = activeRef.current;
    const route = routeDetail?.route;
    if (!active || !route || busy || route.driverId || !route.vehicleId ||
      route.dispatchedAt || route.actualStart ||
      !['planned', 'assigned'].includes(route.status) ||
      !['planned', 'ready_for_dispatch'].includes(route.workflowStatus)) return;
    beginRead(active); setError(null); setNotice(null); setAssignmentDrivers(null);
    try {
      const roster = await active.readDrivers();
      if (mountedRef.current && activeRef.current === active) {
        setAssignmentDrivers(roster);
        setDriverAssignment({ routeId: route.id, expectedUpdatedAt: route.updatedAt,
          vehicleId: route.vehicleId, driverId: '' });
      }
    } catch (cause) {
      if (activeRef.current !== active) return;
      if (mountedRef.current) setError(`Driver roster could not be loaded. ${failureCopy(cause)}`);
      if (!active.isActive()) {
        clearSessionView();
        void active.end().catch(() => undefined);
      }
    } finally { finishRead(active); }
  };

  const loadMoreAssignmentDrivers = async () => {
    const active = activeRef.current;
    const current = assignmentDrivers;
    if (!active || !current?.nextCursor || busy) return;
    beginRead(active); setError(null);
    try {
      const next = await active.readDrivers(current.nextCursor);
      if (mountedRef.current && activeRef.current === active) {
        const seen = new Set(current.drivers.map((driver) => driver.id));
        setAssignmentDrivers({ ...next,
          drivers: [...current.drivers, ...next.drivers.filter((driver) => !seen.has(driver.id))] });
      }
    } catch (cause) {
      if (activeRef.current !== active) return;
      if (mountedRef.current) { setDriverAssignment(null); setAssignmentDrivers(null);
        setError(`Driver roster could not be confirmed. ${failureCopy(cause)}`); }
      if (!active.isActive()) {
        clearSessionView();
        void active.end().catch(() => undefined);
      }
    } finally { finishRead(active); }
  };

  const submitDriverAssignment = async () => {
    const active = activeRef.current;
    const current = driverAssignment;
    const driver = assignmentDrivers?.drivers.find((item) => item.id === current?.driverId);
    if (!active || !current || !driver || busy || driver.employmentStatus !== 'active' ||
      !['available', 'off_duty'].includes(driver.status)) return;
    setBusy(true); setError(null); setNotice(null); setRouteDetail(null);
    try {
      const changed = await active.assignInitialRouteDriver(current.routeId,
        current.expectedUpdatedAt, driver.id);
      const fresh = await active.readRouteDetail(current.routeId);
      if (fresh.route.id !== current.routeId || fresh.route.driverId !== driver.id ||
        fresh.route.vehicleId !== current.vehicleId ||
        fresh.route.updatedAt !== changed.updatedAt || fresh.route.status !== 'assigned') {
        throw new Error('Fresh route data did not confirm the driver assignment.');
      }
      if (mountedRef.current && activeRef.current === active) {
        setRouteDetail(fresh);
        setRoutes((previous) => previous ? { ...previous, routes: previous.routes.map((route) =>
          route.id === fresh.route.id ? { ...route, ...fresh.route } : route) } : null);
        setNotice(`Driver ${driver.firstName} ${driver.lastName} was assigned and verified on this route.`);
      }
    } catch (cause) {
      if (activeRef.current !== active) return;
      if (mountedRef.current) {
        setRoutes(null); setRouteDetail(null);
        setError(`Driver assignment could not be confirmed. ${failureCopy(cause)} Refresh routes before another change.`);
      }
      if (!active.isActive()) {
        clearSessionView();
        void active.end().catch(() => undefined);
      }
    } finally {
      if (mountedRef.current) {
        setDriverAssignment(null); setAssignmentDrivers(null); setBusy(false);
      }
    }
  };

  return <Box component="section" aria-label={session ? undefined : 'Scoped support session'} sx={{ mt: 6, borderTop: '1px solid #D9DED7', pt: 3 }}>
    <Typography variant="h6" fontWeight={700}>Scoped support session</Typography>
    <Typography variant="body2" color="text.secondary" sx={{ mt: .5, maxWidth: 760 }}>
      Documented, time-limited access for this organization only. This is not customer impersonation or full workspace access. {supportWritesUiEnabled
        ? 'Only confirmed customer-name, contact, unstarted job-label, initial route-driver assignment and open-exception acknowledgement are available here.' : 'Changes remain disabled.'}
    </Typography>
    {!session && error && <Alert severity="error" role="alert" sx={{ mt: 2 }}>{error}</Alert>}
    {!session && notice && <Alert severity="success" role="status" sx={{ mt: 2 }}>{notice}</Alert>}
    {!session ? <Stack spacing={2} sx={{ mt: 3, maxWidth: 700 }}>
      <TextField label="Support reason" value={reason} onChange={(event) => setReason(event.target.value)}
        multiline minRows={2} inputProps={{ maxLength: 500 }} required
        helperText={`${reason.trim().length}/500 characters · at least 10 required`} />
      <TextField label="Ticket reference (optional)" value={ticket} onChange={(event) => setTicket(event.target.value)} inputProps={{ maxLength: 128 }} />
      <Box><Button variant="contained" sx={{ bgcolor: '#286847', '&:hover': { bgcolor: '#20583B' } }} onClick={() => void start()} disabled={busy || reason.trim().length < 10 || reason.trim().length > 500 || ticket.trim().length > 128}>
        {closing ? 'Ending support session…' : busy ? 'Opening…' : 'Start audited support session'}
      </Button></Box>
    </Stack> : <Dialog fullScreen open onClose={busy && !reading ? undefined : () => void end()} aria-labelledby="scoped-support-workspace-title">
      <Box component="section" aria-label="Scoped support session" sx={{ minHeight: '100vh', bgcolor: '#FBFAF7', color: '#303937', fontFamily: trovanTypography.uiFontFamily }}>
      <Stack direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" gap={1.5} alignItems={{ sm: 'center' }}
        sx={{ position: 'sticky', top: 0, zIndex: 2, px: { xs: 2, md: 5 }, py: 2, bgcolor: '#08131E', color: '#F4F7F5', boxShadow: '0 6px 20px rgba(8,19,30,.18)' }}>
        <Box sx={{ minWidth: 0 }}><Typography variant="overline" sx={{ color: '#B4D5C1', letterSpacing: '.11em' }}>
          {supportWorkspaceFixture ? 'Staff workspace · synthetic fixture' : 'Trovan support access · audited'}
        </Typography>
          <Typography id="scoped-support-workspace-title" component="h1" sx={{ fontSize: { xs: 23, md: 30 }, fontWeight: 700, lineHeight: 1.2 }}>Viewing {organization.name}</Typography>
          <Typography variant="body2" sx={{ color: '#C9D5CF' }}>Expires {formatTime(session.expiresAt)} · exits automatically when the session expires</Typography>
          {supportWorkspaceFixture && workspaceContext && <Typography variant="body2" sx={{ color: '#C9D5CF', overflowWrap: 'anywhere', mt: 0.5 }}>
            {workspaceContext.ticket ? `Ticket ${workspaceContext.ticket} · ` : ''}Reason: {workspaceContext.reason}
          </Typography>}
        </Box>
        <Button variant="outlined" onClick={() => void end()} disabled={busy && !reading}
          sx={{ color: '#F4F7F5', borderColor: '#91AA9C', alignSelf: { xs: 'flex-start', sm: 'center' }, '&:hover': { borderColor: '#F4F7F5' } }}>End support session</Button>
      </Stack>
      <Box sx={{ maxWidth: 1380, mx: 'auto', px: { xs: 2, md: 5 }, py: { xs: 3, md: 4 } }}>
      {error && <Alert severity="error" role="alert" sx={{ mb: 2 }}>{error}</Alert>}
      {notice && <Alert severity="success" role="status" sx={{ mb: 2 }}>{notice}</Alert>}
      <Typography variant="body2" color="text.secondary">Scoped operational diagnosis only. Customer sign-in, billing, credentials, proof files, and unrestricted customer actions are unavailable.</Typography>
      {profile && <Typography variant="body2" sx={{ mt: 2 }}>Organization: {profile.organization.name} · Timezone: {profile.organization.serviceTimezone || 'Not set'}</Typography>}
      {supportWorkspaceFixture ? <StaffSupportWorkspaceNavigation
        current={activeSection === 'roster' ? rosterView : activeSection} pending={busy}
        onSelect={view => {
          if (view === 'overview') { setActiveSection('overview'); setError(null); }
          else void load(view);
        }} /> : <Stack component="nav" aria-label="Support workspace views" direction="row" gap={1} flexWrap="wrap" sx={{ mt: 3, pb: 2, borderBottom: '1px solid #D9DED7' }}>
        <Button variant={activeSection === 'overview' ? 'contained' : 'outlined'} aria-current={activeSection === 'overview' ? 'page' : undefined}
          sx={supportNavButtonSx} disabled={busy} onClick={() => { setActiveSection('overview'); setError(null); }}>Overview</Button>
        <Button variant={activeSection === 'activity' ? 'contained' : 'outlined'} aria-current={activeSection === 'activity' ? 'page' : undefined}
          sx={supportNavButtonSx} aria-disabled={busy} onClick={() => void load('activity')}>Session activity</Button>
        <Button variant={activeSection === 'routes' ? 'contained' : 'outlined'} aria-current={activeSection === 'routes' ? 'page' : undefined}
          sx={supportNavButtonSx} aria-disabled={busy} onClick={() => void load('routes')}>Read recent routes</Button>
        <Button variant={activeSection === 'exceptions' ? 'contained' : 'outlined'} aria-current={activeSection === 'exceptions' ? 'page' : undefined}
          sx={supportNavButtonSx} aria-disabled={busy} onClick={() => void load('exceptions')}>Read unresolved exceptions</Button>
        <Button variant={activeSection === 'jobs' ? 'contained' : 'outlined'} aria-current={activeSection === 'jobs' ? 'page' : undefined}
          sx={supportNavButtonSx} aria-disabled={busy} onClick={() => void load('jobs')}>Read recent jobs</Button>
        <Button variant={activeSection === 'customers' ? 'contained' : 'outlined'} aria-current={activeSection === 'customers' ? 'page' : undefined}
          sx={supportNavButtonSx} aria-disabled={busy} onClick={() => void load('customers')}>Read recent customers</Button>
        <Button variant={activeSection === 'roster' && rosterView === 'drivers' ? 'contained' : 'outlined'} aria-current={activeSection === 'roster' && rosterView === 'drivers' ? 'page' : undefined}
          sx={supportNavButtonSx} aria-disabled={busy} onClick={() => void load('drivers')}>Read drivers</Button>
        <Button variant={activeSection === 'roster' && rosterView === 'vehicles' ? 'contained' : 'outlined'}
          aria-current={activeSection === 'roster' && rosterView === 'vehicles' ? 'page' : undefined}
          sx={supportNavButtonSx} aria-disabled={busy} onClick={() => void load('vehicles')}>Read vehicles</Button>
      </Stack>}
      {activeSection === 'overview' && <Box component="section" aria-label="Support operational overview" sx={{ mt: 4 }}>
        {supportWorkspaceFixture && <StaffSupportWorkspaceScope />}
        <Stack direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" alignItems={{ sm: 'center' }} gap={2}>
          <Box><Typography variant="h5" fontWeight={700}>Operational snapshot</Typography>
            <Typography color="text.secondary" sx={{ mt: .5, maxWidth: 760 }}>Recent route, job and exception records for {organization.name}, read through this audited support session.</Typography></Box>
          <Button variant="outlined" sx={supportNavButtonSx} aria-disabled={busy} onClick={() => void load('overview')}>
            {overview ? 'Refresh operational snapshot' : 'Load operational snapshot'}
          </Button>
        </Stack>
        {!overview && <Typography color="text.secondary" sx={{ mt: 4 }}>No snapshot loaded. Load it to review recent operational records; no customer account or customer API is used.</Typography>}
        {overview && <>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 2 }}>
            Loaded {formatTime(overview.loadedAt)} · first-page snapshot, not company totals. Each view is capped at {overview.routes.limit} records; more records may exist.
          </Typography>
          <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: 'repeat(3, minmax(0, 1fr))' }, mt: 3, borderTop: '1px solid #D9DED7', borderBottom: '1px solid #D9DED7' }}>
            {([
              { label: 'Recent routes shown', value: overview.routes.routes.length, more: Boolean(overview.routes.nextCursor), color: '#286847' },
              { label: 'Recent jobs shown', value: overview.jobs.jobs.length, more: Boolean(overview.jobs.nextCursor), color: '#286847' },
              { label: 'Unresolved exceptions shown', value: overview.exceptions.exceptions.length, more: Boolean(overview.exceptions.nextCursor), color: '#A3473C' },
            ] as const).map((item) => <Box key={item.label} component="section" aria-label={item.label} sx={{ py: 3, pr: 2, borderBottom: { xs: '1px solid #D9DED7', sm: 0 }, '&:last-child': { borderBottom: 0 } }}>
              <Typography sx={{ fontSize: 34, lineHeight: 1.1, fontWeight: 700, color: item.color }}>{item.value}</Typography>
              <Typography sx={{ mt: .7, fontWeight: 600 }}>{item.label}</Typography>
              {item.more && <Typography variant="body2" color="text.secondary">More records available</Typography>}
            </Box>)}
          </Box>
          <Stack direction={{ xs: 'column', md: 'row' }} gap={{ xs: 3, md: 6 }} sx={{ mt: 4 }}>
            <Box sx={{ flex: 1, minWidth: 0 }}><Typography fontWeight={700}>Recent routes</Typography>
              {overview.routes.routes.length === 0 && <Typography color="text.secondary" sx={{ mt: 1 }}>No recent routes in this page.</Typography>}
              {overview.routes.routes.slice(0, 3).map((route) => <Stack key={route.id} direction="row" justifyContent="space-between" gap={1} sx={{ py: 1.2, borderBottom: '1px solid #E4E8E2' }}>
                <Typography>Route {route.id.slice(0, 8)}</Typography><Typography variant="body2" color="text.secondary">{route.workflowStatus.replace(/_/g, ' ')}</Typography>
              </Stack>)}
              <Button sx={supportActionButtonSx} disabled={busy} onClick={() => void load('routes')}>Review routes</Button>
            </Box>
            <Box sx={{ flex: 1, minWidth: 0 }}><Typography fontWeight={700}>Unresolved exceptions</Typography>
              {overview.exceptions.exceptions.length === 0 && <Typography color="text.secondary" sx={{ mt: 1 }}>No unresolved exceptions in this page.</Typography>}
              {overview.exceptions.exceptions.slice(0, 3).map((item) => <Stack key={item.id} direction="row" justifyContent="space-between" gap={1} sx={{ py: 1.2, borderBottom: '1px solid #E4E8E2' }}>
                <Typography>{supportExceptionLabels[item.code]}</Typography><Typography variant="body2" color="text.secondary">{item.status === 'OPEN' ? 'Open' : 'Acknowledged'}</Typography>
              </Stack>)}
              <Button sx={supportActionButtonSx} disabled={busy} onClick={() => void load('exceptions')}>Review exceptions</Button>
            </Box>
          </Stack>
        </>}
      </Box>}
      {activeSection === 'activity' && activity?.supportSession.id === session.id &&
        <Box component="section" aria-label="Support session activity" sx={{ mt: 4 }}>
          <Typography variant="h5" fontWeight={700}>This session’s activity</Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 1, maxWidth: 760 }}>
            Every support read and correction is recorded. This view shows the actor, action and time;
            before-and-after values remain in the protected audit record.
          </Typography>
          {activity.activity.length === 0 && <Typography color="text.secondary" sx={{ mt: 2 }}>No activity returned.</Typography>}
          {activity.activity.map((entry) => <Stack key={entry.id} direction={{ xs: 'column', sm: 'row' }}
            justifyContent="space-between" gap={1} sx={{ py: 1.5, borderBottom: '1px solid #D9DED7' }}>
            <Box><Typography fontWeight={600}>{supportActivityLabels[entry.action] || 'Support action'}</Typography>
              <Typography variant="body2" color="text.secondary">Trovan staff {entry.actorId.slice(0, 8)} · {entry.entityType.replace(/_/g, ' ')} {entry.entityId.slice(0, 8)}</Typography></Box>
            <Typography variant="body2" color="text.secondary">{formatTime(entry.createdAt)}</Typography>
          </Stack>)}
          {activity.nextCursor && <Button sx={supportActionButtonSx} disabled={busy}
            onClick={() => void loadNext('activity')}>Load more activity</Button>}
        </Box>}
      {activeSection === 'routes' && routes && <Box component="section" aria-label="Recent support routes" sx={{ mt: 4 }}><Typography fontWeight={700}>Recent routes ({routes.routes.length} shown, {routes.limit} per page)</Typography>
        {routes.routes.length === 0 && <Typography color="text.secondary" sx={{ mt: 1 }}>No current routes returned.</Typography>}
        {routes.routes.map((route) => <Stack key={route.id} direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" gap={1} sx={{ py: 1.5, borderBottom: '1px solid #D9DED7' }}>
          <Box><Typography fontWeight={600}>Route {route.id.slice(0, 8)}</Typography><Typography variant="body2" color="text.secondary">{route.jobCount} jobs · {route.workflowStatus.replace(/_/g, ' ')}</Typography></Box>
          <Stack direction={{ xs: 'column', sm: 'row' }} alignItems={{ sm: 'center' }} gap={1}>
            <Typography variant="body2" color="text.secondary">Updated {formatTime(route.updatedAt)}</Typography>
            <Button size="small" sx={supportActionButtonSx} disabled={busy} onClick={() => void loadRouteDetail(route.id)}
              aria-label={`Review route ${route.id.slice(0, 8)}`}>Review route</Button>
          </Stack>
        </Stack>)}
        {routes.nextCursor && <Button sx={supportActionButtonSx} disabled={busy} onClick={() => void loadNext('routes')}>Load more routes</Button>}
      </Box>}
      {activeSection === 'routes' && routeDetail && <Box component="section" aria-label="Support route detail" sx={{ mt: 3, borderTop: '1px solid #D9DED7', pt: 2 }}>
        <Stack direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" gap={1}>
          <Box><Typography fontWeight={700}>Route {routeDetail.route.id.slice(0, 8)}</Typography>
            <Typography variant="body2" color="text.secondary">{routeDetail.route.workflowStatus.replace(/_/g, ' ')} · {routeDetail.route.jobCount} jobs on route</Typography></Box>
          <Button size="small" sx={supportActionButtonSx} onClick={() => setRouteDetail(null)}>Close route detail</Button>
        </Stack>
        <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>Driver: {routeDetail.route.driverId ? routeDetail.route.driverId.slice(0, 8) : 'Unassigned'} · Vehicle: {routeDetail.route.vehicleId ? routeDetail.route.vehicleId.slice(0, 8) : 'Unassigned'}</Typography>
        {supportWritesUiEnabled && !routeDetail.route.driverId && routeDetail.route.vehicleId &&
          !routeDetail.route.dispatchedAt && !routeDetail.route.actualStart &&
          ['planned', 'assigned'].includes(routeDetail.route.status) &&
          ['planned', 'ready_for_dispatch'].includes(routeDetail.route.workflowStatus) &&
          <Button size="small" sx={supportActionButtonSx} disabled={busy}
            onClick={() => void openDriverAssignment()}>Assign initial driver</Button>}
        {routeDetail.truncated && <Alert severity="warning" sx={{ mt: 2 }}>Only the first {routeDetail.limit} route jobs are shown.</Alert>}
        <Box component="section" aria-label="Route stop status" sx={{ mt: 2.5, pt: 2, borderTop: '1px solid #D9DED7' }}>
          <Typography fontWeight={700}>Recorded stop status</Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: .5 }}>
            Tenant-bound operational outcomes only. Driver location, notes and proof files are not shown.
          </Typography>
          {routeDetail.stopsTruncated && <Alert severity="warning" sx={{ mt: 1.5 }}>
            Only the first {routeDetail.stopLimit} stop statuses are shown.
          </Alert>}
          {routeDetail.stops.length === 0 && <Typography variant="body2" color="text.secondary" sx={{ mt: 1.5 }}>
            No tenant-bound stop status is recorded for the visible jobs yet.
          </Typography>}
          {routeDetail.stops.map((stop) => <Box key={`${stop.sequence}:${stop.jobId}`}
            sx={{ py: 1.25, borderBottom: '1px solid #E5E9E3' }}>
            <RouteStopStatusSummary mode="staff-support" sequence={stop.sequence}
              jobLabel={routeDetail.jobs.find((job) => job.id === stop.jobId)?.customerName || 'Job'}
              status={stop.status} planned={formatTime(stop.plannedArrival)} arrived={formatTime(stop.actualArrival)}
              departed={stop.actualDeparture ? formatTime(stop.actualDeparture) : null} proofRequired={stop.proofRequired} />
          </Box>)}
        </Box>
        {routeDetail.jobs.length === 0 && <Typography color="text.secondary" sx={{ mt: 2 }}>No accessible jobs are linked to this route.</Typography>}
        {routeDetail.jobs.map((job, index) => <Box key={job.id} sx={{ py: 1.5, borderBottom: '1px solid #D9DED7' }}>
          <Typography fontWeight={600}>{index + 1}. {job.customerName || 'Unnamed job'}</Typography>
          <Typography variant="body2" color="text.secondary">{job.status.replace(/_/g, ' ')} · {job.pickupAddress} → {job.deliveryAddress}</Typography>
          <Typography variant="body2" color="text.secondary">Window {formatTime(job.timeWindowStart)} – {formatTime(job.timeWindowEnd)}</Typography>
        </Box>)}
      </Box>}
      {activeSection === 'exceptions' && exceptions && <Box component="section" aria-label="Unresolved support exceptions" sx={{ mt: 4 }}>
        <Typography fontWeight={700}>Unresolved exceptions ({exceptions.exceptions.length} shown, {exceptions.limit} per page)</Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mt: .5 }}>Only status and fixed exception categories are shown. Customer-entered messages and details are withheld.</Typography>
        {exceptions.exceptions.length === 0 && <Typography color="text.secondary" sx={{ mt: 2 }}>No unresolved organization-scoped exceptions returned.</Typography>}
        {exceptions.exceptions.map((item) => <Stack key={item.id} direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" alignItems={{ sm: 'center' }} gap={1} sx={{ py: 1.5, borderBottom: '1px solid #D9DED7' }}>
          <Box><Typography fontWeight={600}>{supportExceptionLabels[item.code]}</Typography>
            <Typography variant="body2" color="text.secondary">{item.routeId ? `Route ${item.routeId.slice(0, 8)}` : 'No linked route'} · Opened {formatTime(item.createdAt)}</Typography></Box>
          <Stack direction="row" gap={1} alignItems="center">
            <Chip size="small" label={item.status === 'OPEN' ? 'Open' : 'Acknowledged'} color={item.status === 'OPEN' ? 'warning' : 'default'} />
            {supportWritesUiEnabled && item.status === 'OPEN' && item.routeId &&
              <Button size="small" sx={supportActionButtonSx} disabled={busy}
                onClick={() => setExceptionAcknowledgement(item)}
                aria-label={`Acknowledge ${supportExceptionLabels[item.code]} on route ${item.routeId.slice(0, 8)}`}>
                Acknowledge
              </Button>}
          </Stack>
        </Stack>)}
        {exceptions.nextCursor && <Button sx={supportActionButtonSx} disabled={busy} onClick={() => void loadNext('exceptions')}>Load more exceptions</Button>}
      </Box>}
      {activeSection === 'jobs' && jobs && <Box component="section" aria-label="Recent support jobs" sx={{ mt: 4 }}><Typography fontWeight={700}>Recent jobs ({jobs.jobs.length} shown, {jobs.limit} per page)</Typography>
        {jobs.jobs.length === 0 && <Typography color="text.secondary" sx={{ mt: 1 }}>No current jobs returned.</Typography>}
        {jobs.jobs.map((job) => <Stack key={job.id} direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" gap={1} sx={{ py: 1.5, borderBottom: '1px solid #D9DED7' }}>
          <Typography>{job.customerName || 'Unnamed job'}</Typography><Stack direction="row" gap={1} alignItems="center">
            <Typography variant="body2" color="text.secondary">{job.status} · Updated {formatTime(job.updatedAt)}</Typography>
            {supportWritesUiEnabled && ['pending', 'unscheduled'].includes(job.status) && !job.assignedRouteId &&
              <Button size="small" sx={supportActionButtonSx} disabled={busy} onClick={() => setJobCorrection({ id: job.id,
                expectedRevision: job.revision, expectedCustomerName: job.customerName,
                customerName: job.customerName })}>Correct job label</Button>}</Stack>
        </Stack>)}
        {jobs.nextCursor && <Button sx={supportActionButtonSx} disabled={busy} onClick={() => void loadNext('jobs')}>Load more jobs</Button>}
      </Box>}
      {activeSection === 'customers' && customers && <Box component="section" aria-label="Recent support customers" sx={{ mt: 4 }}><Typography fontWeight={700}>Recent customers ({customers.customers.length} shown, {customers.limit} per page)</Typography>
        {customers.customers.length === 0 && <Typography color="text.secondary" sx={{ mt: 1 }}>No customers returned.</Typography>}
        {customers.customers.map((customer) => <Stack key={customer.id} direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" gap={1} alignItems={{ sm: 'center' }} sx={{ py: 1.5, borderBottom: '1px solid #D9DED7' }}>
          <Typography>{customer.name}</Typography><Stack direction="row" gap={1} alignItems="center"><Typography variant="body2" color="text.secondary">Updated {formatTime(customer.updatedAt)}</Typography>
            {supportWritesUiEnabled && <Button size="small" sx={supportActionButtonSx} disabled={busy} onClick={() => setCorrection({ id: customer.id, expectedName: customer.name, name: customer.name })}>Correct name</Button>}
            {supportWritesUiEnabled && <Button size="small" sx={supportActionButtonSx} disabled={busy} onClick={() => void openContactCorrection(customer)}>Correct contact</Button>}</Stack>
        </Stack>)}
        {customers.nextCursor && <Button sx={supportActionButtonSx} disabled={busy} onClick={() => void loadNext('customers')}>Load more customers</Button>}
      </Box>}
      {activeSection === 'roster' && drivers && <Box component="section" aria-label="Support drivers" sx={{ mt: 4 }}><Typography fontWeight={700}>Drivers ({drivers.drivers.length} shown, {drivers.limit} per page)</Typography>
        {drivers.drivers.length === 0 && <Typography color="text.secondary" sx={{ mt: 1 }}>No current drivers returned.</Typography>}
        {drivers.drivers.map((driver) => <Stack key={driver.id} direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" gap={1} sx={{ py: 1.5, borderBottom: '1px solid #D9DED7' }}>
          <Typography>{driver.firstName} {driver.lastName}</Typography>
          <Typography variant="body2" color="text.secondary">{driver.employmentStatus.replace(/_/g, ' ')} · {driver.status.replace(/_/g, ' ')} · Updated {formatTime(driver.updatedAt)}</Typography>
        </Stack>)}
        {drivers.nextCursor && <Button sx={supportActionButtonSx} disabled={busy} onClick={() => void loadNext('drivers')}>Load more drivers</Button>}
      </Box>}
      {activeSection === 'roster' && vehicles && <Box component="section" aria-label="Support vehicles" sx={{ mt: 4 }}><Typography fontWeight={700}>Vehicles ({vehicles.vehicles.length} shown, {vehicles.limit} per page)</Typography>
        {vehicles.vehicles.length === 0 && <Typography color="text.secondary" sx={{ mt: 1 }}>No current vehicles returned.</Typography>}
        {vehicles.vehicles.map((vehicle) => <Stack key={vehicle.id} direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" gap={1} sx={{ py: 1.5, borderBottom: '1px solid #D9DED7' }}>
          <Typography>{vehicle.year} {vehicle.make} {vehicle.model}</Typography>
          <Typography variant="body2" color="text.secondary">{vehicle.vehicleType.replace(/_/g, ' ')} · {vehicle.status.replace(/_/g, ' ')} · Updated {formatTime(vehicle.updatedAt)}</Typography>
        </Stack>)}
        {vehicles.nextCursor && <Button sx={supportActionButtonSx} disabled={busy} onClick={() => void loadNext('vehicles')}>Load more vehicles</Button>}
      </Box>}
      <Dialog open={Boolean(correction)} onClose={busy ? undefined : () => setCorrection(null)} fullWidth maxWidth="sm">
        <DialogTitle>Correct customer name?</DialogTitle>
        <DialogContent><Typography sx={{ mb: 2 }}>This changes the customer record in {organization.name}. The support session and before/after names are audited.</Typography>
          <TextField autoFocus fullWidth label="Customer name" sx={supportFieldSx} value={correction?.name || ''} inputProps={{ maxLength: 200 }}
            onChange={(event) => setCorrection((current) => current ? { ...current, name: event.target.value } : null)} /></DialogContent>
        <DialogActions><Button sx={supportActionButtonSx} disabled={busy} onClick={() => setCorrection(null)}>Cancel</Button>
          <Button variant="contained" sx={{ bgcolor: '#286847', '&:hover': { bgcolor: '#20583B' } }}
            disabled={busy || !correction?.name.trim() || correction.name.trim() === correction.expectedName || correction.name.trim().length > 200}
            onClick={() => void submitCorrection()}>{busy ? 'Saving…' : 'Save correction'}</Button></DialogActions>
      </Dialog>
      <Dialog open={Boolean(contactCorrection)} onClose={busy ? undefined : () => setContactCorrection(null)} fullWidth maxWidth="sm" aria-labelledby="support-contact-title">
        <DialogTitle id="support-contact-title">Correct customer contact?</DialogTitle>
        <DialogContent><Typography sx={{ mb: 2 }}>This changes only the email and phone on {contactCorrection?.customerName} in {organization.name}. The support session and masked before/after values are audited. Blank clears a field.</Typography>
          <Stack spacing={2} sx={{ mt: 1 }}>
            <TextField autoFocus fullWidth type="email" label="Contact email" sx={supportFieldSx} value={contactCorrection?.email ?? ''}
              inputProps={{ maxLength: 100 }} onChange={(event) => setContactCorrection((current) => current
                ? { ...current, email: event.target.value } : null)} />
            <TextField fullWidth type="tel" label="Contact phone" sx={supportFieldSx} value={contactCorrection?.phone ?? ''}
              inputProps={{ maxLength: 20 }} onChange={(event) => setContactCorrection((current) => current
                ? { ...current, phone: event.target.value } : null)} />
          </Stack></DialogContent>
        <DialogActions><Button sx={supportActionButtonSx} disabled={busy} onClick={() => setContactCorrection(null)}>Cancel</Button>
          <Button variant="contained" sx={{ bgcolor: '#286847', '&:hover': { bgcolor: '#20583B' } }}
            disabled={busy || !contactCorrection ||
              (contactCorrection.email.trim() || null) === contactCorrection.expectedEmail &&
                (contactCorrection.phone.trim() || null) === contactCorrection.expectedPhone ||
              Boolean(contactCorrection.email.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactCorrection.email.trim())) ||
              contactCorrection.email.trim().length > 100 || contactCorrection.phone.trim().length > 20}
            onClick={() => void submitContactCorrection()}>{busy ? 'Saving…' : 'Save contact correction'}</Button></DialogActions>
      </Dialog>
      <Dialog open={Boolean(jobCorrection)} onClose={busy ? undefined : () => setJobCorrection(null)} fullWidth maxWidth="sm">
        <DialogTitle>Correct unstarted job label?</DialogTitle>
        <DialogContent><Typography sx={{ mb: 2 }}>This changes the customer label on this unassigned job in {organization.name}. The prior label, revision, support session and correction are audited.</Typography>
          <TextField autoFocus fullWidth label="Job customer label" sx={supportFieldSx} value={jobCorrection?.customerName || ''}
            inputProps={{ maxLength: 200 }} onChange={(event) => setJobCorrection((current) => current
              ? { ...current, customerName: event.target.value } : null)} /></DialogContent>
        <DialogActions><Button sx={supportActionButtonSx} disabled={busy} onClick={() => setJobCorrection(null)}>Cancel</Button>
          <Button variant="contained" sx={{ bgcolor: '#286847', '&:hover': { bgcolor: '#20583B' } }}
            disabled={busy || !jobCorrection?.customerName.trim() ||
              jobCorrection.customerName.trim() === jobCorrection.expectedCustomerName ||
              jobCorrection.customerName.trim().length > 200}
            onClick={() => void submitJobCorrection()}>{busy ? 'Saving…' : 'Save job correction'}</Button></DialogActions>
      </Dialog>
      <Dialog open={Boolean(exceptionAcknowledgement)}
        onClose={busy ? undefined : () => setExceptionAcknowledgement(null)}
        fullWidth maxWidth="sm" aria-labelledby="support-exception-ack-title">
        <DialogTitle id="support-exception-ack-title">Acknowledge open exception?</DialogTitle>
        <DialogContent><Typography sx={{ mb: 1 }}>Confirm acknowledgement of {exceptionAcknowledgement
          ? supportExceptionLabels[exceptionAcknowledgement.code] : 'this exception'} on route {exceptionAcknowledgement?.routeId?.slice(0, 8)} in {organization.name}.</Typography>
          <Typography variant="body2" color="text.secondary">This records your Trovan staff identity and the status change. It does not resolve the exception or change the route.</Typography>
        </DialogContent>
        <DialogActions><Button sx={supportActionButtonSx} disabled={busy}
          onClick={() => setExceptionAcknowledgement(null)}>Cancel</Button>
          <Button variant="contained" sx={{ bgcolor: '#286847', '&:hover': { bgcolor: '#20583B' } }}
            disabled={busy || !exceptionAcknowledgement}
            onClick={() => void submitExceptionAcknowledgement()}>
            {busy ? 'Acknowledging…' : 'Confirm acknowledgement'}
          </Button></DialogActions>
      </Dialog>
      <Dialog open={Boolean(driverAssignment)}
        onClose={busy ? undefined : () => { setDriverAssignment(null); setAssignmentDrivers(null); }}
        fullWidth maxWidth="sm" aria-labelledby="support-driver-assignment-title">
        <DialogTitle id="support-driver-assignment-title">Assign initial route driver?</DialogTitle>
        <DialogContent>
          <Typography sx={{ mb: 2 }}>Assign a driver to route {driverAssignment?.routeId.slice(0, 8)} in {organization.name}. This changes route, job and fleet state; the staff action is audited. It does not dispatch the route.</Typography>
          <TextField autoFocus select fullWidth disabled={busy} label="Driver" sx={supportFieldSx}
            value={driverAssignment?.driverId || ''}
            onChange={(event) => setDriverAssignment((current) => current
              ? { ...current, driverId: event.target.value } : null)}>
            <MenuItem value="" disabled>Choose an available driver</MenuItem>
            {assignmentDrivers?.drivers.filter((driver) => driver.employmentStatus === 'active' &&
              ['available', 'off_duty'].includes(driver.status) &&
              (!driver.currentVehicleId || driver.currentVehicleId === driverAssignment?.vehicleId))
              .map((driver) => <MenuItem key={driver.id} value={driver.id}>
                {driver.firstName} {driver.lastName} · {driver.status.replace(/_/g, ' ')}
              </MenuItem>)}
          </TextField>
          {assignmentDrivers?.nextCursor && <Button sx={{ ...supportActionButtonSx, mt: 1 }}
            disabled={busy && !reading} aria-disabled={busy} onClick={() => void loadMoreAssignmentDrivers()}>
            {reading ? 'Loading drivers…' : 'Load more drivers'}
          </Button>}
          {assignmentDrivers && assignmentDrivers.drivers.length === 0 &&
            <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>No drivers returned for this organization.</Typography>}
        </DialogContent>
        <DialogActions>
          {reading ? <Button sx={supportActionButtonSx} onClick={() => void end()}>End support session</Button> : <>
            <Button sx={supportActionButtonSx} disabled={busy}
              onClick={() => { setDriverAssignment(null); setAssignmentDrivers(null); }}>Cancel</Button>
            <Button variant="contained" sx={{ bgcolor: '#286847', '&:hover': { bgcolor: '#20583B' } }}
              disabled={busy || !driverAssignment?.driverId} onClick={() => void submitDriverAssignment()}>
              {busy ? 'Assigning…' : 'Confirm assignment'}
            </Button>
          </>}
        </DialogActions>
      </Dialog>
      </Box>
      </Box>
    </Dialog>}
  </Box>;
}

export default function StaffPortalPage({ onSignOut }: { onSignOut: () => void }) {
  const [view, setView] = useState<'overview' | 'organizations' | 'leads' | 'bounces'>('organizations');
  const [page, setPage] = useState<StaffOrganizationPage | null>(null);
  const [selected, setSelected] = useState<StaffOrganization | null>(null);
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [actionOpen, setActionOpen] = useState(false);
  const [reason, setReason] = useState('');

  const loadPage = useCallback(async () => {
    setLoading(true);
    setError(null);
    try { setPage(await listStaffOrganizations()); }
    catch (cause) { setError(failureCopy(cause)); }
    finally { setLoading(false); }
  }, []);

  useEffect(() => { void loadPage(); }, [loadPage]);

  const openDetail = useCallback(async (id: string) => {
    setDetailLoading(true);
    setError(null);
    setNotice(null);
    try {
      const detail = await getStaffOrganization(id);
      if (detail.id !== id) throw new Error('Organization detail did not match the requested account.');
      setSelected(detail);
      setPage((current) => current ? {
        ...current,
        organizations: current.organizations.map((item) => item.id === detail.id
          ? { ...item, serviceAccess: detail.serviceAccess, billing: detail.billing } : item),
      } : current);
    }
    catch (cause) {
      setSelected(null);
      setPage(null);
      setActionOpen(false);
      setError(`Organization details could not be verified. ${failureCopy(cause)} Refresh the organization list before taking another action.`);
    }
    finally { setDetailLoading(false); }
  }, []);

  const loadMore = async () => {
    if (!page?.nextCursor) return;
    setLoading(true);
    setError(null);
    try {
      const next = await listStaffOrganizations(page.nextCursor);
      setPage({ organizations: [...page.organizations, ...next.organizations], nextCursor: next.nextCursor });
    } catch (cause) { setError(failureCopy(cause)); }
    finally { setLoading(false); }
  };

  const targetStatus = selected?.serviceAccess.status === 'active' ? 'suspended' : 'active';
  const submitChange = async () => {
    if (!selected || reason.trim().length < 10 || saving) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const expectedVersion = selected.serviceAccess.version + 1;
      const submitted = await changeStaffServiceAccess(selected.id, targetStatus, selected.serviceAccess.version, reason.trim());
      const refreshed = await getStaffOrganization(selected.id);
      if (submitted.status !== targetStatus || submitted.version !== expectedVersion ||
        refreshed.id !== selected.id || refreshed.serviceAccess.status !== targetStatus ||
        refreshed.serviceAccess.version !== expectedVersion) {
        throw new Error('Fresh organization data disagrees with the requested service state or version.');
      }
      setSelected(refreshed);
      setPage((current) => current ? {
        ...current,
        organizations: current.organizations.map((item) => item.id === refreshed.id
          ? { ...item, serviceAccess: refreshed.serviceAccess, billing: refreshed.billing } : item),
      } : current);
      setNotice(`${refreshed.name} is now ${targetStatus}.`);
    } catch (cause) {
      setSelected(null);
      setPage(null);
      setError(`The service change could not be confirmed. ${failureCopy(cause)}${cause instanceof ApiError && cause.status === 409
        ? '' : ' Refresh the organization list before taking another action.'}`);
    } finally {
      setActionOpen(false);
      setReason('');
      setSaving(false);
    }
  };

  const filtered = useMemo(() => page?.organizations.filter((item) =>
    `${item.name} ${item.slug}`.toLowerCase().includes(query.trim().toLowerCase())) ?? [], [page, query]);

  const eyebrow = { color: '#738078', fontSize: 11, fontWeight: 800, letterSpacing: '.16em', textTransform: 'uppercase' } as const;
  const rule = { borderColor: '#D9DED7' };

  return <Box sx={{ minHeight: '100vh', bgcolor: '#FBFAF7', color: '#303937', fontFamily: trovanTypography.uiFontFamily }}>
    <Box component="header" sx={{ bgcolor: '#08131E', color: 'white', px: { xs: 2, md: 6 }, py: 1.3, display: 'flex', alignItems: 'center', gap: 4, minHeight: 80 }}>
      <Box component="img" src={trovanBrandAssets.halfScript} alt="Trovan" sx={{ width: 144, height: 37, objectFit: 'contain' }} />
      <Typography fontWeight={700} sx={{ display: { xs: 'none', sm: 'block' } }}>Company operations</Typography>
      <Typography variant="body2" sx={{ color: '#C4CDC9', ml: 'auto', display: { xs: 'none', sm: 'block' } }}>Trovan staff</Typography>
      <Button size="small" onClick={onSignOut} sx={{ color: '#E8EFEC', ml: { xs: 'auto', sm: 0 }, whiteSpace: 'nowrap', textTransform: 'none' }}>Sign out</Button>
    </Box>
    <Box component="nav" aria-label="Company operations" sx={{
      px: { xs: 2.5, md: 6 }, borderBottom: '1px solid #D9DED7',
      display: { xs: 'grid', sm: 'flex' }, gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
      columnGap: { xs: 2.5, sm: 4 },
    }}>
      {([
        ['overview', 'Overview'],
        ['organizations', 'Organizations'],
        ['leads', 'Website requests'],
        ['bounces', 'Email delivery'],
      ] as const).map(([key, label]) => <Button key={key} aria-current={view === key ? 'page' : undefined}
        onClick={() => { setView(key); setSelected(null); setError(null); setNotice(null); }}
        sx={{
          color: view === key ? '#286847' : '#53615B',
          borderBottom: view === key ? '2px solid #286847' : '2px solid transparent', borderRadius: 0,
          whiteSpace: { xs: 'normal', sm: 'nowrap' }, py: 1.5, px: 0,
          minWidth: { xs: 0, sm: 'max-content' }, minHeight: 44, flexShrink: 0,
          justifyContent: { xs: 'flex-start', sm: 'center' }, textAlign: 'start',
          textTransform: 'none', fontWeight: view === key ? 700 : 500,
          '&:focus-visible': { outline: '2px solid #286847', outlineOffset: '-3px' },
        }}>
        {label}
      </Button>)}
    </Box>
    <Box component="main" sx={{ maxWidth: 1440, mx: 'auto', px: { xs: 2.5, md: 6 }, py: { xs: 4, md: 5 } }}>
      {view === 'overview' ? <StaffRevenueOverviewPage /> : view !== 'organizations'
        ? <StaffMarketingPage key={view} view={view} /> : <>
      {error && <Alert severity="error" role="alert" sx={{ mb: 2 }} onClose={() => setError(null)}>{error}</Alert>}
      {notice && <Alert severity="success" sx={{ mb: 2 }} onClose={() => setNotice(null)}>{notice}</Alert>}
      {selected ? <>
        <Button onClick={() => { setSelected(null); setError(null); }} sx={{ mb: 4, color: '#456856', textTransform: 'none', fontWeight: 700, px: 0 }}>← All organizations</Button>
        <Stack direction={{ xs: 'column', md: 'row' }} justifyContent="space-between" gap={2} alignItems={{ md: 'end' }}>
          <Box><Typography sx={eyebrow}>Organization / {selected.slug}</Typography>
            <Typography component="h1" sx={{ fontFamily: 'Georgia, serif', fontSize: { xs: 36, md: 46 }, lineHeight: 1.13, mt: .5 }}>{selected.name}</Typography>
            <Typography color="text.secondary" sx={{ mt: 1 }}>{selected.id}</Typography></Box>
          <Stack direction="row" spacing={1} flexWrap="wrap">
            <Chip label={`Billing · ${billingLabel(selected.billing)}`} sx={{ bgcolor: '#FFF0E8', color: '#9A5130' }} />
            <Chip label={`Service ${selected.serviceAccess.status}`} sx={{ bgcolor: selected.serviceAccess.status === 'active' ? '#E8F5EC' : '#FDEBEC', color: selected.serviceAccess.status === 'active' ? '#286847' : '#AD4143' }} />
          </Stack>
        </Stack>
        <Divider sx={{ ...rule, mt: 3 }} />
        <Box sx={{ py: 2, fontWeight: 700, borderBottom: '2px solid #3A7456', width: 'fit-content' }}>Overview</Box>
        <Stack direction={{ xs: 'column', md: 'row' }} spacing={{ xs: 4, md: 6 }} sx={{ mt: 4 }}>
          <Box sx={{ flex: '1 1 65%', minWidth: 0 }}>
            <Typography sx={eyebrow}>Current position</Typography>
            <Stack direction={{ xs: 'column', sm: 'row' }} sx={{ my: 2.5 }}>
              <Box sx={{ flex: 1, py: 1, pr: 3, borderRight: { sm: '1px solid #D9DED7' } }}>
                <Typography sx={eyebrow}>Latest bound subscription invoice</Typography>
                <Typography sx={{ fontFamily: 'Georgia, serif', fontSize: 30, mt: .5 }}>{billingLabel(selected.billing)}</Typography>
                <Typography variant="body2" color="text.secondary">{selected.billing.invoiceId || 'No verified invoice'} · checked {formatTime(selected.billing.checkedAt)}</Typography>
              </Box>
              <Box sx={{ flex: 1, py: 1, pl: { sm: 3 } }}>
                <Typography sx={eyebrow}>Service access</Typography>
                <Typography sx={{ fontFamily: 'Georgia, serif', fontSize: 30, mt: .5, textTransform: 'capitalize' }}>{selected.serviceAccess.status}</Typography>
                <Typography variant="body2" color="text.secondary">Changed {formatTime(selected.serviceAccess.changedAt)} · version {selected.serviceAccess.version}</Typography>
              </Box>
            </Stack>
            <Divider sx={rule} />
            <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ mt: 3 }}>
              <Box><Typography variant="h6" fontWeight={700}>Billing evidence</Typography><Typography variant="body2" color="text.secondary">From the bound Stripe subscription. Service decisions remain separate.</Typography></Box>
              <Button onClick={() => void openDetail(selected.id)} disabled={detailLoading}>Refresh</Button>
            </Stack>
            {detailLoading && <CircularProgress size={20} sx={{ mt: 2 }} />}
            <Stack spacing={1} sx={{ mt: 3 }}>
              <Stack direction="row" justifyContent="space-between"><Typography>Invoice status</Typography><Typography fontWeight={700}>{selected.billing.invoiceStatus || 'Unknown'}</Typography></Stack>
              <Divider sx={rule} />
              <Stack direction="row" justifyContent="space-between"><Typography>Subscription status</Typography><Typography fontWeight={700}>{selected.billing.subscriptionStatus || 'Unknown'}</Typography></Stack>
              <Divider sx={rule} />
              <Stack direction="row" justifyContent="space-between"><Typography>Evidence source</Typography><Typography fontWeight={700}>{selected.billing.source.replace(/_/g, ' ')}</Typography></Stack>
            </Stack>
            {selected.billing.state === 'unknown' && <Alert severity="warning" sx={{ mt: 3 }}>Payment is not verified. Check Stripe directly before making a billing decision.</Alert>}
          </Box>
          <Box sx={{ flex: '1 1 35%', borderLeft: { md: '1px solid #D9DED7' }, pl: { md: 4 } }}>
            <Typography sx={eyebrow}>Trovan controls</Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mt: 1.5 }}>Actions affect the customer workspace, not Stripe invoices. Staff identity and reason are recorded.</Typography>
            <Divider sx={{ ...rule, my: 2.5 }} />
            <Typography fontWeight={700}>Support access</Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mt: .6 }}>{supportUiEnabled
              ? supportWritesUiEnabled
                ? 'The five confirmed actions are customer name and contact corrections, unstarted job label correction, initial driver assignment and open exception acknowledgement. Full customer workspace entry remains disabled.'
                : 'Scoped support reads are available below. Full customer workspace entry and changes remain disabled.'
              : 'Not enabled. Hosted identity and audit acceptance are required before support tools can be used.'}</Typography>
            <Divider sx={{ ...rule, my: 2.5 }} />
            <Typography fontWeight={700}>{selected.serviceAccess.status === 'active' ? 'Pause service' : 'Restore service'}</Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mt: .6 }}>A manual decision {selected.serviceAccess.status === 'active' ? 'blocks all customer sign-in' : 'restores customer sign-in'}. It does not change billing.</Typography>
            <Button sx={{ mt: 2 }} color={selected.serviceAccess.status === 'active' ? 'error' : 'success'} variant="outlined" disabled={detailLoading} onClick={() => { setReason(''); setActionOpen(true); }}>
              {selected.serviceAccess.status === 'active' ? 'Pause customer access' : 'Restore customer access'}
            </Button>
            {selected.serviceAccess.reason && <Typography variant="body2" color="text.secondary" sx={{ mt: 2 }}>Last reason: {selected.serviceAccess.reason}</Typography>}
          </Box>
        </Stack>
        <StaffPilotTermsControls key={`terms:${selected.id}`} organizationId={selected.id} organizationName={selected.name} />
        <StaffEvaluationControls key={selected.id} organizationId={selected.id} organizationName={selected.name} />
        {supportUiEnabled && selected.serviceAccess.status === 'active' &&
          <StaffSupportPanel key={`${selected.id}:${selected.serviceAccess.version}`} organization={selected} />}
      </> : <>
        <Stack direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" gap={2} alignItems={{ sm: 'end' }}>
          <Box><Typography sx={eyebrow}>Trovan company operations</Typography><Typography component="h1" sx={{ fontFamily: 'Georgia, serif', fontSize: { xs: 40, md: 50 }, mt: .5 }}>Organizations</Typography><Typography color="text.secondary">Review service access and verified invoice evidence.</Typography></Box>
          <Button variant="outlined" onClick={() => void loadPage()} disabled={loading}>Refresh list</Button>
        </Stack>
        <Divider sx={{ ...rule, my: 3 }} />
        <TextField fullWidth label="Search loaded organizations" value={query} onChange={(event) => setQuery(event.target.value)} size="small" sx={{ maxWidth: 420, mb: 2, bgcolor: 'white' }} />
        {loading && !page && <CircularProgress size={24} />}
        {!loading && !page && <Typography color="text.secondary">Current organization data is unavailable. Refresh the list before taking another action.</Typography>}
        {page && filtered.length === 0 && <Typography color="text.secondary">No matching organizations in the loaded page.</Typography>}
        <Box component="section" aria-label="Organizations">
          {filtered.map((item) => <Box key={item.id} sx={{ borderBottom: '1px solid #D9DED7' }}>
            <Button fullWidth onClick={() => void openDetail(item.id)} sx={{ textAlign: 'left', textTransform: 'none', color: '#303937', py: 2.5, px: 0, display: 'flex', justifyContent: 'space-between', gap: 2 }}>
              <Box><Typography fontWeight={700} fontSize={19}>{item.name}</Typography><Typography variant="body2" color="text.secondary">{item.slug}</Typography></Box>
              <Stack alignItems="flex-end" spacing={.5}><Typography fontWeight={700} color={item.serviceAccess.status === 'active' ? '#286847' : '#AD4143'}>{item.serviceAccess.status}</Typography><Typography variant="body2" color="text.secondary">Billing: {billingLabel(item.billing)}</Typography>{item.billing.checkedAt && <Typography variant="caption" color="text.secondary">Checked {formatTime(item.billing.checkedAt)}</Typography>}</Stack>
            </Button>
          </Box>)}
        </Box>
        {page?.nextCursor && <Button onClick={() => void loadMore()} disabled={loading} sx={{ mt: 2 }}>Load more</Button>}
      </>}
      </>}
    </Box>
    <Dialog open={actionOpen && Boolean(selected)} onClose={saving ? undefined : () => setActionOpen(false)} fullWidth maxWidth="sm">
      <DialogTitle>{targetStatus === 'suspended' ? 'Suspend customer service?' : 'Reactivate customer service?'}</DialogTitle>
      <DialogContent>
        <Typography sx={{ mb: 2 }}>This will {targetStatus === 'suspended' ? 'block all customer sign-in for' : 'restore customer sign-in for'} <strong>{selected?.name}</strong>. This does not change billing or Stripe.</Typography>
        <TextField autoFocus fullWidth multiline minRows={3} label="Required reason (at least 10 characters)" value={reason} onChange={(event) => setReason(event.target.value)} inputProps={{ maxLength: 500 }} helperText={`${reason.trim().length}/500 characters`} />
      </DialogContent>
      <DialogActions sx={{ p: 2 }}><Button onClick={() => setActionOpen(false)} disabled={saving}>Cancel</Button><Button variant="contained" color={targetStatus === 'suspended' ? 'error' : 'success'} onClick={() => void submitChange()} disabled={saving || reason.trim().length < 10 || reason.trim().length > 500}>{saving ? 'Saving…' : targetStatus === 'suspended' ? 'Confirm suspension' : 'Confirm reactivation'}</Button></DialogActions>
    </Dialog>
  </Box>;
}
