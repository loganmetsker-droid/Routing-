import { useEffect, useState } from 'react';
import { ApiError } from '../../services/apiClient';
import { useMarkRouteRunMessagesReadMutation, type RouteRunMessageRecord } from './api/routeRunsApi';

// A query, unread badge, closed drawer or background tab isn't a read.
// Recheck actual painted rows just before posting, including portaled overlays.
export function useVisibleReceipts<T extends HTMLElement = HTMLDivElement>(
  routeRunId: string, messages: RouteRunMessageRecord[], side: 'DRIVER' | 'DISPATCH', open = true,
) {
  const { mutateAsync } = useMarkRouteRunMessagesReadMutation();
  const [root, setRoot] = useState<T | null>(null);
  const eligible = messages.filter(message => message.routeId === routeRunId && (side === 'DRIVER'
    ? message.senderRole === 'DISPATCH' && !message.readByDriverAt
    : message.senderRole === 'DRIVER' && !message.readByDispatchAt)).map(m => m.id).join(',');
  useEffect(() => {
    if (!open || !root || !routeRunId || !eligible || !window.IntersectionObserver) return;
    const pending = new Set(eligible.split(','));
    const shown = new Set<HTMLElement>();
    const retried = new Set<string>();
    let disposed = false;
    let timer: number | undefined;
    const flush = () => {
      if (document.hidden || !document.hasFocus() || document.body.dataset.sessionMasked) return;
      const messageIds: string[] = [];
      for (const el of shown) {
        const id = el.dataset.receiptId;
        if (!el.isConnected || !id || !pending.has(id)) continue;
        const box = el.getBoundingClientRect();
        if (!el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))) continue;
        messageIds.push(id);
        pending.delete(id);
      }
      for (let i = 0; i < messageIds.length; i += 100) {
        const batch = messageIds.slice(i, i + 100);
        void mutateAsync({ routeRunId, messageIds: batch }).catch(error => {
          if (disposed || !(error instanceof ApiError) || (error.status !== 408 && error.status < 500)) return;
          // Retry once through the same visibility checks, never replay after navigation.
          for (const id of batch) {
            if (retried.has(id)) continue;
            retried.add(id);
            pending.add(id);
          }
          if (pending.size) schedule();
        });
      }
    };
    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(flush, 300);
    };
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const el = entry.target as HTMLElement;
        if (entry.intersectionRatio >= 0.5) shown.add(el);
        else shown.delete(el);
      }
      schedule();
    }, { threshold: 0.5 });
    root.querySelectorAll('[data-receipt-id]').forEach(el => observer.observe(el));
    const mask = new MutationObserver(schedule);
    mask.observe(document.body, { attributes: true, attributeFilter: ['data-session-masked'] });
    window.addEventListener('focus', schedule);
    document.addEventListener('visibilitychange', schedule);
    return () => {
      window.clearTimeout(timer);
      disposed = true;
      observer.disconnect();
      mask.disconnect();
      window.removeEventListener('focus', schedule);
      document.removeEventListener('visibilitychange', schedule);
    };
  }, [root, routeRunId, eligible, open, mutateAsync]);
  return setRoot;
}
