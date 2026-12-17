import { useEffect, useRef } from 'react';
import { getSession, type AuthUser } from '../../services/api.session';
import { getTrovanDataMode, isLocalPreviewHost } from '../../services/dataMode';

export const canViewFleetMap = (user?: AuthUser) =>
  Boolean(user?.organizationId && user.id && (user.roles?.length ? user.roles : [user.role]).some(
    role => ['OWNER', 'ADMIN', 'DISPATCHER', 'VIEWER'].includes(String(role).toUpperCase()),
  ));

export function fleetMonitorHref() {
  // Never copy desk URLs, credentials, customer IDs or public tracking tokens.
  return isLocalPreviewHost(window.location.hostname)
    ? '/fleet-map?dataMode=' + getTrovanDataMode()
    : '/fleet-map';
}

export function monitorChannel(user: AuthUser) {
  if (!canViewFleetMap(user) || !user.sessionId || typeof BroadcastChannel !== 'function') return null;
  // Never put a credential, location, route payload, or authentication capability on this bus.
  return 'trovan.fleet-focus.v1:' + JSON.stringify([user.organizationId, user.id, user.sessionId]);
}

export function usePublishDeskSelection(routeId: string | null) {
  const channelRef = useRef<BroadcastChannel>();
  const current = useRef<string | null>(null);
  const enabled = Boolean(routeId);
  useEffect(() => {
    current.current = routeId;
    if (routeId) channelRef.current?.postMessage({ type: 'dispatch-route', routeId });
  }, [routeId]);
  useEffect(() => {
    if (!enabled || typeof BroadcastChannel !== 'function') return;
    let closed = false;
    void getSession().then(({ user }) => {
      const name = monitorChannel(user);
      if (closed || !name) return;
      const channel = new BroadcastChannel(name);
      channelRef.current = channel;
      const publish = () => {
        if (current.current) channel.postMessage({ type: 'dispatch-route', routeId: current.current });
      };
      channel.onmessage = event => { if (event.data?.type === 'request-focus') publish(); };
      publish();
    }).catch(() => { /* Following another window is optional and fails closed. */ });
    return () => { closed = true; channelRef.current?.close(); channelRef.current = undefined; };
  }, [enabled]);
}
