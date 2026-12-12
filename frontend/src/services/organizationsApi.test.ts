import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getCurrentOrganization,
  getOrganizationInvitations,
  invitationDeliveryFeedback,
  getOrganizationMembers,
  updateCurrentOrganizationSettings,
} from './organizationsApi';

describe('organizationsApi notification settings', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('distinguishes a local intent, provider acknowledgement, and an unconfirmed or missing response', () => {
    const accepted = { provider: 'workos', status: 'PENDING', providerState: 'PENDING', providerInvitationId: 'synthetic-receipt' };
    expect(invitationDeliveryFeedback({ provider: 'local', status: 'PENDING' }).message).toMatch(/no email was sent/i);
    expect(invitationDeliveryFeedback(accepted).message).toMatch(/accepted the invitation request.*delivery and workspace access are not confirmed/i);
    for (const record of [null, { ...accepted, lastError: 'private-provider-diagnostic' }, { ...accepted, providerInvitationId: '' },
      { ...accepted, status: 'UNKNOWN' }, { provider: 'unknown', status: 'PENDING' }]) {
      const result = invitationDeliveryFeedback(record);
      expect(result.severity).toBe('warning');
      expect(result.message).toMatch(/unconfirmed.*before submitting again/i);
      expect(result.message).not.toMatch(/private-provider-diagnostic|synthetic-receipt/);
    }
    expect(invitationDeliveryFeedback({ ...accepted, status: 'REVOKED' }).message).toMatch(/provider revocation is not confirmed/i);
  });

  for (const [key, getList, row] of [
    ['members', getOrganizationMembers, { id: 'member-a', role: 'DISPATCHER' }],
    ['invitations', getOrganizationInvitations, { id: 'invite-a', role: 'DRIVER' }],
  ] as const) {
    it(`retains nonempty ${key} and does not mistake an unavailable list for an empty team`, async () => {
      vi.stubGlobal('localStorage', { getItem: () => 'synthetic-token' });
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      for (const data of [{ items: [row], total: 1 }, { [key]: [row] }]) {
        fetchMock.mockResolvedValueOnce(Response.json({ data }));
        expect(await getList()).toMatchObject([row]);
      }
      fetchMock.mockResolvedValueOnce(Response.json({ data: { items: [], total: 0 } }));
      expect(await getList()).toEqual([]);
      fetchMock.mockResolvedValueOnce(Response.json({ data: {} }));
      await expect(getList()).rejects.toThrow('unreadable list');
    });
  }

  it('normalizes timing and completion-evidence controls from the organization', async () => {
    vi.stubGlobal('localStorage', {
      getItem: () => 'token-123',
      setItem: () => undefined,
      removeItem: () => undefined,
      clear: () => undefined,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({
          data: {
            organization: {
              id: 'org-1',
              name: 'Acme Fleet',
              slug: 'acme-fleet',
              settings: {
                branding: {},
                notifications: {
                  emailEnabled: true,
                  smsEnabled: false,
                  defaultChannel: 'email',
                  scheduledEnabled: true,
                  onTheWayEnabled: true,
                  onTheWayMinutesBefore: 45,
                  onTheWayRequirePreviousCompletion: true,
                  completionEnabled: true,
                  failureEnabled: false,
                  completionVarianceThresholdMeters: 300,
                },
              },
            },
          },
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );

    const organization = await getCurrentOrganization();

    expect(organization?.settings?.notifications).toEqual(expect.objectContaining({
      defaultChannel: 'email',
      onTheWayMinutesBefore: 45,
      onTheWayRequirePreviousCompletion: true,
      failureEnabled: false,
      completionVarianceThresholdMeters: 300,
    }));
  });

  it('sends the canonical notification-control payload', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: { organization: null } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('localStorage', {
      getItem: () => 'token-123',
      setItem: () => undefined,
      removeItem: () => undefined,
      clear: () => undefined,
    });

    await updateCurrentOrganizationSettings({
      notificationEmailEnabled: true,
      notificationSmsEnabled: false,
      defaultNotificationChannel: 'email',
      notificationScheduledEnabled: true,
      notificationOnTheWayEnabled: true,
      notificationOnTheWayMinutesBefore: 30,
      notificationOnTheWayRequirePreviousCompletion: true,
      notificationCompletionEnabled: true,
      notificationFailureEnabled: true,
      completionVarianceThresholdMeters: 250,
    });

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/organizations/current/settings'),
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({
          notificationEmailEnabled: true,
          notificationSmsEnabled: false,
          defaultNotificationChannel: 'email',
          notificationScheduledEnabled: true,
          notificationOnTheWayEnabled: true,
          notificationOnTheWayMinutesBefore: 30,
          notificationOnTheWayRequirePreviousCompletion: true,
          notificationCompletionEnabled: true,
          notificationFailureEnabled: true,
          completionVarianceThresholdMeters: 250,
        }),
      }),
    );
  });
});
