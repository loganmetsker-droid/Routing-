import { describe, expect, it } from 'vitest';
import type { PlatformWebhookDeliveryRecord } from './api.types';
import { webhookReplayFeedback } from './platformApi';

const delivery = (status: string, failureReason: string | null = null): PlatformWebhookDeliveryRecord => ({
  id: 'delivery-1', endpointId: 'endpoint-1', organizationId: 'organization-1',
  eventType: 'job.updated', status, attempts: 1, failureReason, payload: {},
});

describe('webhook replay feedback', () => {
  it('reports delivery only after the backend confirms delivery', () => {
    expect(webhookReplayFeedback(delivery('DELIVERED'))).toEqual({ notice: 'Webhook delivery replayed.', error: null });
  });

  it('labels a queued replay as pending rather than delivered', () => {
    expect(webhookReplayFeedback(delivery('PENDING'))).toEqual({
      notice: 'Webhook replay queued. Refresh deliveries to see the result.', error: null,
    });
  });

  it('surfaces a failed or missing backend result as an error', () => {
    expect(webhookReplayFeedback(delivery('FAILED', 'Receiver returned 503'))).toEqual({
      notice: null, error: 'Receiver returned 503',
    });
    expect(webhookReplayFeedback(null)).toMatchObject({ notice: null, error: expect.any(String) });
  });
});
