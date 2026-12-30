import { useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useIsMutating } from '@tanstack/react-query';
import { getApiBaseUrl, getAuthToken } from './apiClient';
import { clearAuthSession } from './api.session';
import { getSessionRevision } from './customerSessionBoundary';
import './sessionPrivacy.css';

const PERIOD = 20_000;
const DEADLINE = 5_000;

// This read must not refresh lastSeenAt. Leave form state mounted underneath
// the modal during an outage; only a definitive denial ends the session.
export function SessionPrivacy({ initiallyMasked }: { initiallyMasked: boolean }) {
  const modal = useRef<HTMLDialogElement>(null);
  const pausedWrites = useIsMutating({ predicate: mutation => mutation.state.isPaused });
  useLayoutEffect(() => {
    const dialog = modal.current!;
    const token = getAuthToken();
    if (!token) return;
    const revision = getSessionRevision();
    let timer: number | undefined;
    let current: AbortController | undefined;
    let disposed = false;
    let paused = false;
    const same = () => !disposed && getSessionRevision() === revision && getAuthToken() === token;
    const cover = () => {
      document.body.dataset.sessionMasked = 'true';
      // An already open MUI drawer hides its siblings from assistive tech.
      // Only expose this top-layer dialog, never the underlying workspace.
      dialog.removeAttribute('aria-hidden');
      if (!dialog.open) dialog.showModal();
    };
    const uncover = () => {
      delete document.body.dataset.sessionMasked;
      if (dialog.open) dialog.close();
    };
    const cancel = () => {
      window.clearTimeout(timer);
      current?.abort();
      current = undefined;
    };
    const check = async () => {
      if (!same() || current || paused || document.hidden) return;
      window.clearTimeout(timer);
      const attempt = new AbortController();
      current = attempt;
      const deadline = window.setTimeout(() => attempt.abort(), DEADLINE);
      try {
        const response = await fetch(getApiBaseUrl() + '/api/auth/session-status', {
          headers: { Authorization: 'Bearer ' + token },
          cache: 'no-store', redirect: 'error', signal: attempt.signal,
        });
        if (!same() || attempt !== current) return;
        if (response.status === 401 || response.status === 403) {
          cover();
          clearAuthSession();
          return;
        }
        if (response.status !== 204 || attempt.signal.aborted) cover();
        else uncover();
      } catch {
        if (same() && attempt === current) cover();
      } finally {
        window.clearTimeout(deadline);
        if (current === attempt) {
          current = undefined;
          if (same()) timer = window.setTimeout(check, dialog.open ? 5_000 : PERIOD);
        }
      }
    };
    const hide = () => {
      paused = true;
      cancel();
      cover();
    };
    const resume = () => {
      if (document.hidden || !navigator.onLine) return;
      paused = false;
      cover();
      void check();
    };
    const visibility = () => document.hidden ? hide() : resume();
    const retry = () => {
      if (!document.hidden) {
        paused = false;
        void check();
      }
    };
    const button = dialog.querySelector('button')!;
    button.addEventListener('click', retry);
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', resume);
    window.addEventListener('online', resume);
    window.addEventListener('offline', hide);
    if (document.hidden || !navigator.onLine) hide();
    else if (initiallyMasked) resume();
    else timer = window.setTimeout(check, PERIOD);
    return () => {
      disposed = true;
      cancel();
      button.removeEventListener('click', retry);
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', resume);
      window.removeEventListener('online', resume);
      window.removeEventListener('offline', hide);
      uncover();
    };
  }, [initiallyMasked]);
  return createPortal(
    <dialog ref={modal} className="session-privacy" aria-label="Workspace hidden"
      onCancel={event => event.preventDefault()}>
      <strong>Workspace hidden</strong>
      <p role="status">{pausedWrites
        ? 'Waiting for a connection. Keep this screen open. Your pending update may resume automatically and is not confirmed yet.'
        : 'Reconnect to verify access. Unsent drafts remain private.'}</p>
      <button type="button">Check access</button>
    </dialog>,
    document.body,
  );
}
