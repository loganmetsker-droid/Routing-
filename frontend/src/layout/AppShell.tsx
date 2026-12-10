import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import {
  Avatar,
  Box,
  Button,
  Drawer,
  IconButton,
  ListItemIcon,
  Menu,
  MenuItem,
  Popover,
  Stack,
  Tooltip,
  Typography,
  useMediaQuery,
} from '@mui/material';
import { alpha, useTheme } from '@mui/material/styles';
import { fleetDesk } from '../theme/operationalTheme';
import { OperationalThemeBoundary } from '../theme/OperationalThemeBoundary';
import {
  CalendarTodayOutlined,
  CloseOutlined,
  DarkModeOutlined,
  KeyboardDoubleArrowLeftOutlined,
  LightModeOutlined,
  MenuOutlined,
  NotificationsNoneOutlined,
  LogoutOutlined,
  SchoolOutlined,
} from '@mui/icons-material';
import { NavLink, useLocation } from '../router';
import { getActiveNavItem, navSections } from './navConfig';
import { trovanBrandAssets, trovanColors, trovanLayout } from '../theme/designTokens';
import { useTrovanThemeMode } from '../contexts/ThemeContext';
import { getSession, type AuthUser } from '../services/api';
import { PreviewBanner } from '../components/PreviewBanner';
import { WorkspacePolish } from './WorkspacePolish';
import {
  useRuntimeReadinessQuery,
  workspaceRuntimeStatus,
  type WorkspaceRuntimeStatus,
} from '../services/runtimeReadiness';
import { getTrovanDataMode } from '../services/dataMode';
import { useNotificationsOverviewQuery } from '../services/notificationsApi';

type AppShellProps = {
  onLogout: () => void;
  children: ReactNode;
};

const SIDEBAR_COLLAPSE_STORAGE_KEY = 'trovan.shell.sidebarCollapsed';
const COLLAPSED_SIDEBAR_WIDTH = 72;

const pageCopy: Record<string, [string, string]> = {
  '/dashboard': ['Operations Dashboard', ''],
  '/jobs': ['Jobs', 'Create and manage your jobs.'],
  '/customers': ['Customers', 'Manage accounts, service locations, contacts, and delivery requirements'],
  '/drivers': ['Drivers', 'Maintain driver records, credentials, and vehicle assignments.'],
  '/vehicles': ['Vehicles', 'Track fleet availability, capacity, maintenance, and assignment readiness'],
  '/planning': ['Route Planning & Optimization', ''],
  '/routing': ['Route Planning & Optimization', ''],
  '/dispatch': ['Dispatch Board', 'Assign, release, and monitor live work across routes and drivers.'],
  '/route-runs': ['Dispatch', 'Route execution and delivery details'],
  '/tracking': ['Tracking', 'Review reported route progress, driver status, proof, and ETA updates.'],
  '/pod': ['Proof of Delivery', 'Review proof capture, delivery evidence, exceptions, and route-linked records'],
  '/exceptions': ['Exceptions', 'Resolve route blockers, missed windows, POD gaps, and dispatch risks'],
  '/analytics': ['Reports', 'Review the operational measures available for this workspace.'],
  // Settings owns its visible H1. The shell identifies its broader workspace
  // context instead of repeating the page title a second time.
  '/settings': ['Workspace', 'Configure users, rules, notifications, depots, integrations, and preferences'],
  '/academy': ['Trovan Academy', 'Role-based training, workspace tasks, and launch-readiness evidence'],
};

// These destinations provide their own visible h1 through a PageHeader or an
// equivalent page heading. Other destinations retain the shell h1.
const localHeadingPaths = new Set([
  '/academy',
  '/billing',
  '/exceptions',
  '/integrations',
  '/jobs',
  '/route-runs',
  '/settings',
  '/tracking',
  '/vehicles',
]);

function getPageCopy(pathname: string, fallback: string): [string, string] {
  const match = Object.entries(pageCopy).find(([path]) => pathname === path || pathname.startsWith(`${path}/`));
  return match?.[1] ?? [fallback, 'Real-time operational workspace'];
}

function TrovanBrand({ collapsed }: { collapsed: boolean }) {
  return (
    <Box
      sx={{
        position: 'relative',
        display: 'flex',
        alignItems: 'center',
        minWidth: 0,
      }}
    >
      <Box
        component="img"
        src={trovanBrandAssets.halfScript}
        alt="Trovan Dispatch"
        sx={{
          position: 'relative',
          width: collapsed ? 52 : 144,
          height: collapsed ? 20 : 37,
          flex: '0 0 auto',
          objectFit: 'contain',
          objectPosition: collapsed ? 'center center' : 'left center',
          borderRadius: 0,
          filter: 'none',
        }}
      />
    </Box>
  );
}

function NavigationContent({
  pathname,
  collapsed,
  runtimeStatus,
  onNavigate,
}: {
  pathname: string;
  collapsed: boolean;
  runtimeStatus: WorkspaceRuntimeStatus;
  onNavigate?: () => void;
}) {
  const shellFg = '#eef6fc';
  const shellMuted = alpha(shellFg, 0.68);
  const shellLow = alpha(shellFg, 0.60);

  return (
    <Box component="nav" aria-label="Primary navigation" sx={{ display: 'flex', height: '100%', flexDirection: 'column' }}>
      <Box
        sx={{
          height: 84,
          flexShrink: 0,
          px: collapsed ? 0 : 2,
          display: 'flex',
          alignItems: 'center',
          justifyContent: collapsed ? 'center' : 'flex-start',
          bgcolor: fleetDesk.rail,
        }}
      >
        <TrovanBrand collapsed={collapsed} />
      </Box>

      <Box
        sx={{
          flex: 1,
          overflowY: 'auto',
          px: 1,
          pt: 1,
          scrollbarWidth: 'thin',
          scrollbarColor: `${alpha('#fff', 0.16)} transparent`,
          '&::-webkit-scrollbar': { width: 6 },
          '&::-webkit-scrollbar-thumb': {
            bgcolor: alpha('#fff', 0.14),
            borderRadius: 999,
          },
        }}
      >
        {navSections.map((section) => (
          <Box key={section.label} sx={{ mb: 2 }}>
            {!collapsed ? (
              <Typography
                sx={{
                  px: 1.2,
                  mb: 0.7,
                  color: shellLow,
                  fontSize: 11,
                  fontWeight: 800,
                  letterSpacing: '0.12em',
                  textTransform: 'uppercase',
                }}
              >
                {section.label}
              </Typography>
            ) : null}
            <Box sx={{ display: 'grid', gap: 0.35 }}>
              {section.items.map((item) => {
                const selected = pathname === item.to || (item.to !== '/' && pathname.startsWith(`${item.to}/`));
                const navItem = (
                  <Box
                    key={item.to}
                    component={NavLink}
                    to={item.to}
                    aria-current={selected ? 'page' : undefined}
                    onClick={onNavigate}
                    sx={{
                      minHeight: 42,
                      px: collapsed ? 0.6 : 1.25,
                      py: 0.6,
                      borderRadius: '6px',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: collapsed ? 'center' : 'flex-start',
                      gap: 1.15,
                      textDecoration: 'none',
                      color: selected ? '#fff' : shellFg,
                      background: selected ? fleetDesk.railSelected : 'transparent',
                      border: '1px solid transparent',
                      boxShadow: 'none',
                      transition: 'background-color 150ms ease, border-color 150ms ease, color 150ms ease',
                      '&:hover': {
                        bgcolor: selected ? undefined : alpha('#fff', 0.055),
                        color: '#fff',
                      },
                      '&:focus-visible': {
                        outline: 'none',
                        boxShadow: selected
                          ? `inset 3px 0 0 ${fleetDesk.mint}, 0 0 0 2px ${fleetDesk.mint}`
                          : `0 0 0 2px ${fleetDesk.mint}`,
                      },
                      '& svg': {
                        fontSize: 20,
                        strokeWidth: 2,
                      },
                    }}
                  >
                    <item.icon />
                    {!collapsed ? (
                      <Typography sx={{ fontSize: 15, fontWeight: 400, color: 'inherit' }}>
                        {item.label}
                      </Typography>
                    ) : null}
                  </Box>
                );
                return collapsed ? (
                  <Tooltip key={item.to} title={item.label} placement="right" arrow>
                    {navItem}
                  </Tooltip>
                ) : navItem;
              })}
            </Box>
          </Box>
        ))}
      </Box>

      {!collapsed ? (
        <Box sx={{ p: 1.4 }}>
          <Box
            sx={{
              display: 'flex',
              alignItems: 'center',
              gap: 1,
              px: 1.2,
              py: 0.9,
              borderRadius: '9px',
              border: `1px solid ${alpha('#fff', 0.14)}`,
              color: shellFg,
              bgcolor: alpha('#fff', 0.035),
              fontSize: 12,
              fontWeight: 750,
            }}
          >
            <Box
              sx={{
                width: 8,
                height: 8,
                borderRadius: '50%',
                bgcolor: runtimeStatus.state === 'healthy'
                  ? trovanColors.semantic.success
                  : runtimeStatus.state === 'degraded'
                    ? trovanColors.semantic.danger
                    : trovanColors.copper[400],
              }}
            />
            {runtimeStatus.label}
            <Box component="span" sx={{ ml: 'auto', color: shellMuted }}>⌄</Box>
          </Box>
          <Typography sx={{ mt: 1.55, color: shellMuted, fontSize: 10.5, lineHeight: 1.55 }}>
            © {new Date().getFullYear()} Trovan Dispatch
            <br />
            {runtimeStatus.detail}
          </Typography>
        </Box>
      ) : null}
    </Box>
  );
}

export function AppShell(props: AppShellProps) {
  return <OperationalThemeBoundary><AppShellContent {...props} /></OperationalThemeBoundary>;
}

function AppShellContent({ onLogout, children }: AppShellProps) {
  const location = useLocation();
  const theme = useTheme();
  const { mode, toggleMode } = useTrovanThemeMode();
  const isDark = theme.palette.mode === 'dark';
  const isNarrow = useMediaQuery(theme.breakpoints.down('md'));
  const [mobileOpen, setMobileOpen] = useState(false);
  const drawerClose = useRef<HTMLButtonElement>(null);
  const [desktopCollapsed, setDesktopCollapsed] = useState(false);
  const [sessionUser, setSessionUser] = useState<AuthUser | null>(null);
  const [notificationsAnchorEl, setNotificationsAnchorEl] = useState<HTMLElement | null>(null);
  const [accountAnchorEl, setAccountAnchorEl] = useState<HTMLElement | null>(null);
  const runtimeReadinessQuery = useRuntimeReadinessQuery();
  const notificationsQuery = useNotificationsOverviewQuery(Boolean(notificationsAnchorEl));
  const runtimeStatus = workspaceRuntimeStatus(
    getTrovanDataMode(),
    runtimeReadinessQuery.data,
    runtimeReadinessQuery.isError,
  );
  const activeItem = getActiveNavItem(location.pathname);
  const [pageTitle, pageSubtitle] = getPageCopy(location.pathname, activeItem.label);
  const pageOwnsHeading = [...localHeadingPaths].some(
    (path) => location.pathname === path || location.pathname.startsWith(`${path}/`),
  );
  const sidebarWidth = desktopCollapsed ? COLLAPSED_SIDEBAR_WIDTH : 256;
  const isToday = location.pathname === '/dashboard';
  const currentDateLabel = new Date().toLocaleDateString([], {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
  const userLabel = sessionUser?.email || 'Signed-in operator';
  const userInitials =
    userLabel
      .split('@')[0]
      .split(/[.\s_-]+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase())
      .join('') || 'TO';
  const roleLabel = sessionUser?.role
    ? sessionUser.role.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, (char) => char.toUpperCase())
    : 'Operator';

  useEffect(() => {
    if (!isNarrow) setMobileOpen(false);
  }, [isNarrow]);

  useEffect(() => {
    try {
      setDesktopCollapsed(window.localStorage.getItem(SIDEBAR_COLLAPSE_STORAGE_KEY) === '1');
    } catch {
      // Ignore localStorage access issues.
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void getSession()
      .then((session) => {
        if (!cancelled) setSessionUser(session.user);
      })
      .catch(() => {
        if (!cancelled) setSessionUser(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const toggleDesktopCollapsed = () => {
    setDesktopCollapsed((current) => {
      const next = !current;
      try {
        window.localStorage.setItem(SIDEBAR_COLLAPSE_STORAGE_KEY, next ? '1' : '0');
      } catch {
        // Ignore persistence failures.
      }
      return next;
    });
  };

  const openNotifications = (event: MouseEvent<HTMLButtonElement>) => {
    setNotificationsAnchorEl(event.currentTarget);
  };

  const skipToMainContent = (event: MouseEvent<HTMLAnchorElement>) => {
    const mainContent = document.getElementById('main-content');
    if (!mainContent) return;

    event.preventDefault();
    window.history.replaceState(window.history.state, '', '#main-content');
    mainContent.focus({ preventScroll: true });
    mainContent.scrollIntoView({ block: 'start' });
  };

  return (
    <Box
      sx={{
        display: 'grid',
        gridTemplateColumns: { xs: '1fr', md: `${sidebarWidth}px minmax(0, 1fr)` },
        height: '100dvh',
        width: '100%',
        overflow: 'hidden',
        bgcolor: 'background.default',
        color: 'text.primary',
      }}
    >
      <Box
        component="a"
        href="#main-content"
        onClick={skipToMainContent}
        sx={{
          position: 'fixed',
          left: 12,
          top: 12,
          zIndex: 1400,
          transform: 'translateY(-180%)',
          transition: 'transform 150ms ease',
          px: 1.5,
          py: 0.9,
          borderRadius: '7px',
          bgcolor: 'background.paper',
          color: 'text.primary',
          fontSize: 13,
          fontWeight: 800,
          textDecoration: 'none',
          boxShadow: 6,
          '&:focus-visible': { transform: 'translateY(0)', outline: `3px solid ${theme.palette.primary.main}`, outlineOffset: 2 },
        }}
      >
        Skip to main content
      </Box>
      {/* A lazy destination can suspend while the sheet is closing. Unmount the
          portal on close so an aria-hidden backdrop cannot cover the new page. */}
      {isNarrow && mobileOpen ? <Drawer
        open
        SlideProps={{ appear: true, onEntered: () => {
          const close = drawerClose.current;
          const dialog = close?.closest('[role="dialog"]');
          if (close && (dialog === document.activeElement || !dialog?.contains(document.activeElement))) close.focus();
        } }}
        onClose={() => setMobileOpen(false)}
        PaperProps={{
          id: 'mobile-navigation',
          role: 'dialog',
          'aria-modal': true,
          'aria-label': 'Navigation',
          sx: { width: 256, maxWidth: 'calc(100vw - 48px)', bgcolor: fleetDesk.rail, color: '#fff' },
        }}
      >
        <Box sx={{ display: 'flex', justifyContent: 'flex-end', px: 1, pt: 1 }}>
          <IconButton
            ref={drawerClose}
            aria-label="Close navigation"
            onClick={() => setMobileOpen(false)}
            sx={{ color: 'inherit', width: 44, height: 44 }}
          >
            <CloseOutlined />
          </IconButton>
        </Box>
        <Box sx={{ flex: 1, minHeight: 0 }}>
          <NavigationContent
            pathname={location.pathname}
            collapsed={false}
            runtimeStatus={runtimeStatus}
            onNavigate={() => setMobileOpen(false)}
          />
        </Box>
      </Drawer> : null}

      <Box
        component="aside"
        sx={{
          display: { xs: 'none', md: 'block' },
          width: sidebarWidth,
          height: '100dvh',
          minHeight: 0,
          overflow: 'hidden',
          position: 'relative',
          left: 0,
          top: 0,
          zIndex: 1199,
          transition: 'width 180ms ease',
          bgcolor: fleetDesk.rail,
          color: '#fff',
          borderRight: `1px solid ${alpha('#fff', 0.08)}`,
          boxShadow: 'none',
        }}
      >
        <NavigationContent
          pathname={location.pathname}
          collapsed={desktopCollapsed}
          runtimeStatus={runtimeStatus}
          onNavigate={() => setMobileOpen(false)}
        />
        <IconButton
          aria-label={desktopCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          onClick={toggleDesktopCollapsed}
          sx={{
            position: 'absolute',
            right: 12,
            bottom: 22,
            width: 32,
            height: 32,
            color: '#fff',
            bgcolor: alpha('#fff', 0.09),
            '&:hover': { bgcolor: alpha('#fff', 0.14) },
            display: { xs: 'none', md: 'inline-flex' },
          }}
        >
          <KeyboardDoubleArrowLeftOutlined sx={{ transform: desktopCollapsed ? 'rotate(180deg)' : 'none' }} />
        </IconButton>
      </Box>

      <Box
        component="main"
        id="main-content"
        tabIndex={-1}
        sx={{
          minWidth: 0,
          height: '100dvh',
          overflow: 'hidden',
          display: 'flex',
          flexDirection: 'column',
          bgcolor: isToday && !isDark ? '#fff' : 'background.default',
        }}
      >
        <Box
          component="header"
          sx={{
            height: trovanLayout.headerHeight,
            flex: '0 0 auto',
            borderBottom: `1px solid ${theme.palette.divider}`,
            display: 'flex',
            alignItems: 'center',
            gap: { xs: 1, md: 1.4 },
            px: { xs: 1.25, md: 2.25 },
            bgcolor: 'background.paper',
            boxShadow: isDark ? '0 1px 0 rgba(255,255,255,.018)' : '0 1px 8px rgba(11,19,36,.035)',
            position: 'relative',
            zIndex: 10,
          }}
        >
          <IconButton
            aria-label="Open navigation"
            aria-haspopup="dialog"
            aria-expanded={isNarrow && mobileOpen}
            aria-controls={isNarrow && mobileOpen ? 'mobile-navigation' : undefined}
            onClick={() => setMobileOpen(true)}
            sx={{ display: { xs: 'inline-flex', md: 'none' } }}
          >
            <MenuOutlined />
          </IconButton>
          <Box sx={{ minWidth: 0, flex: 1 }}>
            <Typography
              component={pageOwnsHeading ? 'div' : 'h1'}
              sx={{
                m: 0,
                fontSize: isToday ? 16 : { xs: 18, md: 20 },
                lineHeight: 1.08,
                letterSpacing: '-0.025em',
                fontWeight: 800,
              }}
            >
              {isToday ? sessionUser?.organizationSlug || 'Route workspace' : pageTitle}
            </Typography>
            {pageSubtitle ? (
              <Typography sx={{ mt: 0.25, color: 'text.secondary', fontSize: 12.5, lineHeight: 1.25 }}>
                {pageSubtitle}
              </Typography>
            ) : null}
          </Box>

          <Box
            role="group"
            aria-label={`Current operating date: ${currentDateLabel}`}
            sx={{
              height: 40,
              display: { xs: 'none', md: 'inline-flex' },
              minWidth: 150,
              px: 1.5,
              alignItems: 'center',
              justifyContent: 'center',
              gap: 0.9,
              border: '1px solid',
              borderColor: 'divider',
              borderRadius: '8px',
              bgcolor: 'background.paper',
              fontSize: 13,
              fontWeight: 800,
            }}
          >
            <CalendarTodayOutlined sx={{ fontSize: 19 }} />
            {currentDateLabel}
          </Box>
          <Tooltip title={mode === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}>
            <IconButton
              onClick={toggleMode}
              aria-label={mode === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
              sx={{ width: { xs: 44, md: 38 }, height: { xs: 44, md: 38 }, border: '1px solid', borderColor: 'divider', borderRadius: '9px' }}
            >
              {mode === 'dark' ? <LightModeOutlined /> : <DarkModeOutlined />}
            </IconButton>
          </Tooltip>
          <IconButton
            aria-label="Notifications"
            aria-haspopup="dialog"
            aria-expanded={Boolean(notificationsAnchorEl)}
            onClick={openNotifications}
            sx={{ width: { xs: 44, md: 38 }, height: { xs: 44, md: 38 }, border: '1px solid', borderColor: 'divider', borderRadius: '9px' }}
          >
            <NotificationsNoneOutlined />
          </IconButton>
          <Button
            aria-label={`Open account menu for ${userLabel}`}
            aria-haspopup="menu"
            aria-expanded={Boolean(accountAnchorEl)}
            onClick={(event) => setAccountAnchorEl(event.currentTarget)}
            sx={{
              display: 'flex',
              minWidth: 0,
              pl: 0.5,
              pr: 0.75,
              color: 'text.primary',
              textTransform: 'none',
              justifyContent: 'flex-start',
            }}
          >
            <Stack direction="row" alignItems="center" spacing={1} sx={{ minWidth: 0 }}>
              <Avatar sx={{ width: 36, height: 36, bgcolor: fleetDesk.railSelected, color: '#fff', fontSize: 13, fontWeight: 800 }}>{userInitials}</Avatar>
              <Box sx={{ display: { xs: 'none', xl: 'block' }, minWidth: 0, textAlign: 'left' }}>
                <Typography noWrap sx={{ maxWidth: 180, fontSize: 13, fontWeight: 850 }}>{userLabel}</Typography>
                <Typography sx={{ fontSize: 11, color: 'text.secondary' }}>{roleLabel}</Typography>
              </Box>
              <Typography aria-hidden="true" sx={{ display: { xs: 'none', xl: 'block' }, color: 'text.secondary' }}>⌄</Typography>
            </Stack>
          </Button>
        </Box>
        <Popover
          open={Boolean(notificationsAnchorEl)}
          anchorEl={notificationsAnchorEl}
          onClose={() => setNotificationsAnchorEl(null)}
          anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
          transformOrigin={{ vertical: 'top', horizontal: 'right' }}
          slotProps={{ paper: { sx: { width: 300, mt: 1, p: 1.5 } } }}
        >
          <Typography variant="subtitle2" sx={{ fontWeight: 850 }}>
            Notifications
          </Typography>
          {notificationsQuery.isLoading && !notificationsQuery.data ? (
            <Typography role="status" variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
              Checking notification delivery status…
            </Typography>
          ) : null}
          {notificationsQuery.isError ? (
            <Stack spacing={1} sx={{ mt: 0.5 }}>
              <Typography role="alert" variant="body2" color="text.secondary">
                Notification status could not be loaded. This does not mean that no notifications were sent.
              </Typography>
              <Button size="small" onClick={() => void notificationsQuery.refetch()} sx={{ alignSelf: 'flex-start', px: 0 }}>
                Retry notification status
              </Button>
            </Stack>
          ) : null}
          {notificationsQuery.data && !notificationsQuery.isError ? (
            <Stack spacing={0.65} sx={{ mt: 0.5 }}>
              {notificationsQuery.isFetching ? (
                <Typography role="status" variant="caption" color="text.secondary">
                  Refreshing notification delivery status…
                </Typography>
              ) : null}
              {notificationsQuery.data.sentLast24Hours + notificationsQuery.data.failedLast24Hours + notificationsQuery.data.unconfirmedLast24Hours === 0 ? (
                <Typography variant="body2" color="text.secondary">
                  No notification delivery activity was reported in the last 24 hours.
                </Typography>
              ) : (
                <Typography variant="body2" color="text.secondary">
                  {notificationsQuery.data.sentLast24Hours} sent, {notificationsQuery.data.failedLast24Hours} failed, and {notificationsQuery.data.unconfirmedLast24Hours} unconfirmed in the last 24 hours.
                </Typography>
              )}
              {notificationsQuery.data.unconfirmedLast24Hours > 0 ? (
                <Typography variant="caption" color="warning.main">
                  Unconfirmed sends need provider reconciliation; they are not retried automatically.
                </Typography>
              ) : null}
              <Typography variant="caption" color="text.secondary">
                Email {notificationsQuery.data.controls.emailReady ? 'ready' : 'not ready'} · SMS {notificationsQuery.data.controls.smsReady ? 'ready' : 'disabled'}
              </Typography>
              <Typography variant="caption" color="text.secondary">
                Updated {new Date(notificationsQuery.data.generatedAt).toLocaleString()}
              </Typography>
            </Stack>
          ) : null}
          <Button
            component={NavLink}
            to="/exceptions"
            size="small"
            onClick={() => setNotificationsAnchorEl(null)}
            sx={{ mt: 1, px: 0 }}
          >
            Open exceptions
          </Button>
        </Popover>
        <Menu
          anchorEl={accountAnchorEl}
          open={Boolean(accountAnchorEl)}
          onClose={() => setAccountAnchorEl(null)}
          anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
          transformOrigin={{ vertical: 'top', horizontal: 'right' }}
          slotProps={{ paper: { sx: { minWidth: 220, mt: 1 } } }}
        >
          <MenuItem
            component={NavLink}
            to="/academy"
            onClick={() => setAccountAnchorEl(null)}
          >
            <ListItemIcon>
              <SchoolOutlined fontSize="small" />
            </ListItemIcon>
            Help & Training
          </MenuItem>
          <MenuItem
            onClick={() => {
              setAccountAnchorEl(null);
              void onLogout();
            }}
          >
            <ListItemIcon>
              <LogoutOutlined fontSize="small" />
            </ListItemIcon>
            Sign out
          </MenuItem>
        </Menu>

        <Box
          sx={{
            minHeight: 0,
            flex: 1,
            overflow: 'auto',
            px: { xs: 1.5, md: isToday ? '28px' : `${trovanLayout.pagePaddingX}px` },
            py: { xs: 2, md: isToday ? '24px' : `${trovanLayout.pagePaddingY}px` },
            scrollbarGutter: 'stable',
            scrollbarWidth: 'thin',
            scrollbarColor: `${alpha(isDark ? '#fff' : trovanColors.brand.navy950, 0.18)} transparent`,
            '&::-webkit-scrollbar': { width: 8, height: 8 },
            '&::-webkit-scrollbar-thumb': {
              bgcolor: alpha(isDark ? '#fff' : trovanColors.brand.navy950, 0.16),
              borderRadius: 999,
            },
          }}
        >
          <Box sx={{ width: '100%', maxWidth: trovanLayout.pageMaxWidth, mx: 'auto' }}>
            <Box sx={{ '&:has(> *)': { mb: 1.5 } }}><PreviewBanner /></Box>
            <WorkspacePolish pathname={location.pathname}>{children}</WorkspacePolish>
          </Box>
        </Box>
      </Box>
    </Box>
  );
}

export default AppShell;
