import { apiFetch } from './api.session';
import { unwrapApiData } from '@shared/contracts';
import { ApiError } from './apiClient';
import type {
  DispatchTimelineEvent,
  OptimizerEvent,
  OptimizerHealth,
} from './api.types';
import { setLatestOptimizerHealth } from './dispatchShared';

export const getDispatchOptimizerHealthLive = async (): Promise<OptimizerHealth | null> => {
  const response = await apiFetch('/api/dispatch/optimizer/health');
  const data = unwrapApiData<OptimizerHealth | null>(await response.json());
  if (!data || !['healthy', 'degraded', 'unavailable'].includes(data.status)) {
    throw new ApiError('Optimizer health response is unavailable or invalid.', 502);
  }
  setLatestOptimizerHealth(data);
  return data;
};

export const getDispatchOptimizerEventsLive = async (
  limit = 20,
): Promise<OptimizerEvent[]> => {
  try {
    const response = await apiFetch(`/api/dispatch/optimizer/events?limit=${limit}`);
    const data = await response.json();
    return Array.isArray(data) ? data : data.events || [];
  } catch (error) {
    console.error('Error fetching optimizer events:', error);
    return [];
  }
};

export const getDispatchTimelineLive = async (
  params: {
    routeId?: string;
    limit?: number;
    reasonCode?: string;
    action?: string;
    actor?: string;
    source?: 'optimizer' | 'reroute' | 'workflow' | 'system';
    before?: string;
    packId?: string;
  } = {},
): Promise<DispatchTimelineEvent[]> => {
  try {
    const search = new URLSearchParams();
    if (params.routeId) search.set('routeId', params.routeId);
    if (params.limit) search.set('limit', String(params.limit));
    if (params.reasonCode) search.set('reasonCode', params.reasonCode);
    if (params.action) search.set('action', params.action);
    if (params.actor) search.set('actor', params.actor);
    if (params.source) search.set('source', params.source);
    if (params.before) search.set('before', params.before);
    if (params.packId) search.set('packId', params.packId);
    const suffix = search.toString() ? `?${search.toString()}` : '';
    const response = await apiFetch(`/api/dispatch/timeline${suffix}`);
    const data = await response.json();
    return Array.isArray(data) ? data : data.events || [];
  } catch (error) {
    console.error('Error fetching dispatch timeline:', error);
    return [];
  }
};
