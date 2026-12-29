import { type FormEvent, useState } from 'react';
import { useNavigate, useSearchParams } from '../router';
import {
  Box,
  Button,
  CircularProgress,
  Typography,
  Alert,
  Stack,
  TextField,
} from '@mui/material';
import { trovanBrandAssets, trovanColors } from '../theme/designTokens';
import { fleetDesk } from '../theme/operationalTheme';
import {
  beginWorkosLogin,
  isAuthBypassed,
  isDriverOnlyAuthUser,
  login,
  useAuthConfigQuery,
} from '../services/api.session';

import { publicSiteHref } from '../services/publicSiteLinks';

const supportHref = 'mailto:support@trytrovan.com?subject=Trovan%20access%20or%20login%20help';

function getFriendlyLoginError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error || '');
  if (/timed out|backend|network|failed to fetch|unavailable/i.test(message)) {
    return 'We could not reach Trovan sign-in. Retry in a moment or request access/support.';
  }
  return message || 'Login failed. Check your credentials or request access/support.';
}

export default function LoginPage() {
  const [searchParams] = useSearchParams();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const navigate = useNavigate();
  const [loading, setLoading] = useState(false);
  const authBypassed = isAuthBypassed();
  const authConfigQuery = useAuthConfigQuery();
  const authConfig = authConfigQuery.data;
  const checkingSignIn = authConfigQuery.isLoading || authConfigQuery.isFetching;
  const backendUnavailable = !authBypassed && authConfigQuery.isError;
  const workosConfigured =
    authConfig?.preferredProvider === 'workos' &&
    authConfig.enabled &&
    authConfig.configured &&
    authConfig.workos.clientIdConfigured &&
    authConfig.workos.apiKeyConfigured;
  const localLoginAllowed = authConfig?.localLoginAllowed === true;
  const noSignInMethod = !workosConfigured && !localLoginAllowed;
  const showSignInUnavailable = !authBypassed && (
    backendUnavailable || (noSignInMethod && (!checkingSignIn || authConfig !== undefined))
  );
  const showSignInMethods = !authBypassed && !backendUnavailable && !checkingSignIn;
  const providerReady = showSignInMethods && workosConfigured;
  const canUsePassword = showSignInMethods && localLoginAllowed;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!canUsePassword || loading) return;
    setError('');

    try {
      setLoading(true);
      const session = await login(email, password);
      navigate(isDriverOnlyAuthUser(session.user) ? '/driver' : '/dashboard');
    } catch (err: unknown) {
      setError(getFriendlyLoginError(err));
    } finally {
      setLoading(false);
    }
  };

  const handlePreviewLogin = async () => {
    setError('');
    try {
      setLoading(true);
      await login('driver-demo@trovan.local', 'preview');
      navigate('/driver');
    } catch (err: unknown) {
      setError(getFriendlyLoginError(err));
    } finally {
      setLoading(false);
    }
  };

  const handleWorkosLogin = async () => {
    if (!providerReady || loading) return;
    setError('');
    try {
      setLoading(true);
      await beginWorkosLogin();
    } catch (err: unknown) {
      setError(getFriendlyLoginError(err));
      setLoading(false);
    }
  };

  return (
    <Box
      sx={{
        minHeight: '100svh',
        bgcolor: 'background.paper',
        color: 'text.primary',
        '& .MuiButton-root': { minHeight: 44, fontSize: '0.9375rem' },
        '& .MuiButton-contained:not(.Mui-disabled)': {
          background: fleetDesk.accent,
          color: trovanColors.stone[0],
          boxShadow: 'none',
          '&:hover': { background: fleetDesk.accentHover },
        },
        '& :is(a, button):focus-visible': {
          outlineStyle: 'solid',
          outlineWidth: 2,
          outlineColor: (theme) => theme.palette.mode === 'dark' ? fleetDesk.mint : fleetDesk.accent,
          outlineOffset: 3,
        },
      }}
    >
      <Box
        component="header"
        sx={{
          bgcolor: trovanColors.brand.navy900,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 2,
          '& a:focus-visible': { outlineColor: fleetDesk.mint },
          px: { xs: 2.5, sm: 5 },
          py: 1.5,
        }}
      >
          <Box
            component="img"
            src={trovanBrandAssets.halfScript}
            alt="Trovan"
            width={778}
            height={200}
            sx={{ width: { xs: 144, sm: 168 }, maxWidth: '50%', height: 'auto', display: 'block' }}
          />
          <Box component="a" href={publicSiteHref(window.location.hostname, '/')} referrerPolicy="no-referrer" sx={{ display: 'inline-flex', alignItems: 'center', minHeight: 44,
            color: trovanColors.stone[100], fontSize: '0.9375rem', textDecoration: 'underline', textUnderlineOffset: '0.22em' }}>
            Back to website
          </Box>
      </Box>
      <Box component="main" aria-labelledby="workspace-sign-in-title" sx={{
        maxWidth: 480, mx: 'auto', px: { xs: 2.5, sm: 3 }, pt: { xs: 6, sm: 'clamp(64px, 13vh, 140px)' }, pb: 6,
      }}>
          <Typography component="h1" id="workspace-sign-in-title" variant="h4" sx={{
            fontSize: { xs: '2.25rem', sm: '2.75rem' }, lineHeight: 1.1, letterSpacing: '-0.035em',
          }}>
            Welcome back
          </Typography>
          <Typography sx={{ color: 'text.secondary', fontSize: '1rem', lineHeight: 1.55, mt: 1, mb: 3.5 }}>
            Sign in to your team’s route workspace.
          </Typography>

          {authBypassed && (
            <Alert severity="info" sx={{ mb: 2 }}>
              Preview mode is enabled. Sign-in is bypassed locally while the backend is unavailable.
            </Alert>
          )}

          {checkingSignIn ? (
            <Stack role="status" direction="row" spacing={1} alignItems="center" sx={{ mb: 2 }} data-testid="login-loading">
              <CircularProgress size={16} aria-hidden="true" />
              <Typography variant="body2" sx={{ color: 'text.secondary' }}>
                Checking sign-in availability...
              </Typography>
            </Stack>
          ) : null}

          {showSignInUnavailable ? (
            <Alert severity="warning" sx={{ mb: 2, '& .MuiAlert-message': { minWidth: 0, flex: 1 } }} data-testid="login-unavailable">
              <Typography sx={{ fontWeight: 800, mb: 0.5 }}>
                Sign-in is temporarily unavailable.
              </Typography>
              <Typography variant="body2" sx={{ mb: 1.5 }}>
                {backendUnavailable
                  ? 'We couldn’t reach the sign-in service. Try again in a moment, or email our support team.'
                  : 'No sign-in method is available right now. Try again in a moment, or email our support team.'}
              </Typography>
              <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
                <Button
                  variant="contained"
                  size="small"
                  onClick={() => void authConfigQuery.refetch()}
                  disabled={authConfigQuery.isFetching}
                >
                  {authConfigQuery.isFetching ? 'Checking...' : 'Retry'}
                </Button>
                <Button component="a" href={supportHref} variant="outlined" size="small">
                  Request access/support
                </Button>
              </Stack>
            </Alert>
          ) : null}

          {searchParams.get('logout') === 'incomplete' && (
            <Alert severity="warning" sx={{ mb: 2 }}>
              This browser was signed out, but server session revocation could not be confirmed. Sign in again to review and revoke your sessions.
            </Alert>
          )}
          {error && (
            <Alert severity="error" sx={{ mb: 2 }}>
              {error}
            </Alert>
          )}

          {providerReady ? (
            <Button
              variant="contained"
              fullWidth
              size="large"
              sx={{
                mb: authConfig?.localLoginAllowed ? 2 : 0,
              }}
              disabled={loading}
              onClick={handleWorkosLogin}
            >
              {loading ? 'Redirecting...' : 'Continue with WorkOS'}
            </Button>
          ) : null}

          {providerReady && authConfig?.workos.mfaManagedByProvider ? (
            <Typography variant="body2" sx={{ color: 'text.secondary', mt: 1.5 }}>
              Your organization’s sign-in policy applies in WorkOS.
            </Typography>
          ) : null}

          {authBypassed ? (
            <Button
              variant="contained"
              fullWidth
              size="large"
              sx={{ mt: 1 }}
              disabled={loading}
              onClick={handlePreviewLogin}
              data-testid="login-demo"
            >
              {loading ? 'Opening demo...' : 'Open Driver Demo'}
            </Button>
          ) : null}

          {canUsePassword ? (
            <form onSubmit={handleSubmit} data-testid="login-form">
              <TextField
                fullWidth
                label="Email"
                type="email"
                autoComplete="username"
                name="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                margin="normal"
                required
                inputProps={{ 'data-testid': 'login-email' }}
              />
              <TextField
                fullWidth
                label="Password"
                type="password"
                autoComplete="current-password"
                name="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                margin="normal"
                required
                inputProps={{ 'data-testid': 'login-password' }}
              />
              <Button
                type="submit"
                variant={providerReady ? 'outlined' : 'contained'}
                fullWidth
                size="large"
                sx={{
                  mt: 3,
                }}
                disabled={loading}
                data-testid="login-submit"
              >
                {loading
                  ? 'Logging in...'
                  : providerReady
                      ? 'Use Local Admin Login'
                      : 'Sign In'}
              </Button>
            </form>
          ) : null}
          {!authBypassed && !showSignInUnavailable ? (
            <Button component="a" href={supportHref} variant="text" sx={{ mt: 1.5, px: 0.5 }}>
              Request access/support
            </Button>
          ) : null}
      </Box>
    </Box>
  );
}
