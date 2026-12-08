import { useEffect, useRef, useState } from 'react';
import { Alert, Box, Button, CircularProgress, Stack, Typography } from '@mui/material';
import StaffPortalPage from '../pages/StaffPortalPage';
import { beginStaffSignIn, clearStaffSession, completeStaffSignIn, hasStaffToken, signOutStaff, verifyStaffSession } from './staffAuth';
import { ApiError } from '../services/apiClient';
import { trovanBrandAssets } from '../theme/designTokens';

type Status = 'checking' | 'signed-out' | 'ready' | 'denied';

export default function StaffApp() {
  const [status, setStatus] = useState<Status>('checking');
  const [error, setError] = useState('');
  const callback = useRef<Promise<void> | null>(null);
  const isCallback = window.location.pathname === '/auth/callback';
  const handleSignOut = async () => {
    try { await signOutStaff(); }
    catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Sign-out could not be confirmed.');
      setStatus('denied');
    }
  };

  useEffect(() => {
    let cancelled = false;
    const check = async () => {
      try {
        if (isCallback) {
          const query = new URLSearchParams(window.location.search);
          const code = query.get('code');
          if (!code) throw new Error('Missing WorkOS authorization code.');
          if (!callback.current) {
            callback.current = completeStaffSignIn(code, query.get('state'));
            window.history.replaceState(null, '', '/auth/callback');
          }
          await callback.current;
          window.history.replaceState(null, '', '/');
        } else if (hasStaffToken()) await verifyStaffSession();
        if (!cancelled) setStatus(hasStaffToken() ? 'ready' : 'signed-out');
      } catch (cause) {
        if (!cancelled) {
          if (cause instanceof ApiError && (cause.status === 401 || cause.status === 403)) clearStaffSession();
          setError(cause instanceof Error ? cause.message : 'Staff access could not be verified.');
          setStatus('denied');
        }
      }
    };
    void check();
    return () => { cancelled = true; };
  }, [isCallback]);

  if (status === 'ready') return <StaffPortalPage onSignOut={() => void handleSignOut()} />;

  return <Box component="main" sx={{ minHeight: '100vh', bgcolor: '#FBFAF7', display: 'grid', placeItems: 'center', px: 2 }}>
    <Box sx={{ width: '100%', maxWidth: 480, bgcolor: '#fff', border: '1px solid #E7E0D8', borderRadius: 2, overflow: 'hidden' }}>
      <Box sx={{ bgcolor: '#0B1324', px: { xs: 2.5, sm: 4 }, py: 2.5, display: 'flex', justifyContent: 'center' }}>
        <Box component="img" src={trovanBrandAssets.primaryLockupCrop} alt="Trovan — Intelligent Routes. Delivered." sx={{ display: 'block', width: '100%', maxWidth: 360, height: 'auto' }} />
      </Box>
      <Stack spacing={2.5} sx={{ p: { xs: 3, sm: 4 } }}>
        <Typography variant="h4" sx={{ fontFamily: 'Georgia, serif' }}>Company operations</Typography>
        <Typography color="text.secondary">This workspace is for approved Trovan staff only. Customer accounts cannot access it.</Typography>
        {status === 'checking' && <Stack direction="row" spacing={1} alignItems="center"><CircularProgress size={18} /> <span>Verifying staff access…</span></Stack>}
        {status === 'denied' && <Alert severity="error">{error}</Alert>}
        {status !== 'checking' && <Button variant="contained" sx={{ bgcolor: '#386D52', '&:hover': { bgcolor: '#2E5B44' } }} onClick={() => { setError(''); void beginStaffSignIn().catch((cause) => setError(cause instanceof Error ? cause.message : 'Sign-in could not start.')); }}>
          Sign in with WorkOS
        </Button>}
        {error && status !== 'denied' && <Alert severity="error">{error}</Alert>}
      </Stack>
    </Box>
  </Box>;
}
