import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, MoreThan, Repository } from 'typeorm';
import { NotificationDelivery } from './entities/notification-delivery.entity';
import { Job } from '../jobs/entities/job.entity';
import { Customer } from '../customers/entities/customer.entity';
import { Organization } from '../organizations/entities/organization.entity';
import { OrganizationServiceAccess } from '../organizations/entities/organization-service-access.entity';

type NotificationEventType =
  | 'assignment'
  | 'en_route'
  | 'arriving_soon'
  | 'delivered'
  | 'failed_delivery'
  | 'exception'
  | 'eta_updated';

type NotifyCustomerInput = {
  organizationId?: string | null;
  routeId?: string | null;
  routeRunStopId?: string | null;
  jobId?: string | null;
  customerId?: string | null;
  eventType: NotificationEventType;
  trackingUrl?: string | null;
  eta?: string | null;
  reason?: string | null;
  expectedServiceAccessVersion?: number;
};

export type CustomerNotificationPolicy = {
  emailEnabled: boolean;
  smsEnabled: boolean;
  replyToEmail?: string | null;
  scheduledEnabled: boolean;
  onTheWayEnabled: boolean;
  onTheWayMinutesBefore: number;
  onTheWayRequirePreviousCompletion: boolean;
  completionEnabled: boolean;
  failureEnabled: boolean;
  completionVarianceThresholdMeters: number;
};

type BrandingConfig = {
  brandName?: string | null;
  supportEmail?: string | null;
  supportPhone?: string | null;
};

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    @InjectRepository(NotificationDelivery)
    private readonly deliveries: Repository<NotificationDelivery>,
    @InjectRepository(Job)
    private readonly jobs: Repository<Job>,
    @InjectRepository(Customer)
    private readonly customers: Repository<Customer>,
    @InjectRepository(Organization)
    private readonly organizations: Repository<Organization>,
    private readonly configService: ConfigService,
  ) {}

  private getEmailProvider() {
    return this.configService.get<string>('POSTMARK_SERVER_TOKEN')
      ? 'postmark'
      : 'disabled';
  }

  private getSmsProvider() {
    const smsEnabled =
      this.configService.get<string>('SMS_NOTIFICATIONS_ENABLED', 'false') ===
      'true';
    return smsEnabled &&
      this.configService.get<string>('TWILIO_ACCOUNT_SID') &&
      this.configService.get<string>('TWILIO_AUTH_TOKEN') &&
      this.configService.get<string>('TWILIO_FROM_NUMBER')
      ? 'twilio'
      : 'disabled';
  }

  private getOrganizationBranding(
    organization?: Organization | null,
  ): BrandingConfig {
    const settings =
      organization?.settings &&
      typeof organization.settings === 'object' &&
      !Array.isArray(organization.settings)
        ? organization.settings
        : {};
    const branding =
      settings &&
      typeof (settings as Record<string, unknown>).branding === 'object' &&
      (settings as Record<string, unknown>).branding !== null &&
      !Array.isArray((settings as Record<string, unknown>).branding)
        ? ((settings as Record<string, unknown>).branding as Record<string, unknown>)
        : {};

    return {
      brandName:
        typeof branding.brandName === 'string' ? branding.brandName : null,
      supportEmail:
        typeof branding.supportEmail === 'string' ? branding.supportEmail : null,
      supportPhone:
        typeof branding.supportPhone === 'string' ? branding.supportPhone : null,
    };
  }

  private getNotificationConfig(
    organization?: Organization | null,
  ): CustomerNotificationPolicy {
    const settings =
      organization?.settings &&
      typeof organization.settings === 'object' &&
      !Array.isArray(organization.settings)
        ? organization.settings
        : {};
    const notifications =
      settings &&
      typeof (settings as Record<string, unknown>).notifications === 'object' &&
      (settings as Record<string, unknown>).notifications !== null &&
      !Array.isArray((settings as Record<string, unknown>).notifications)
        ? ((settings as Record<string, unknown>).notifications as Record<string, unknown>)
        : {};

    return {
      emailEnabled:
        typeof notifications.emailEnabled === 'boolean'
          ? notifications.emailEnabled
          : true,
      smsEnabled:
        this.configService.get<string>(
          'SMS_NOTIFICATIONS_ENABLED',
          'false',
        ) === 'true' && notifications.smsEnabled === true,
      replyToEmail:
        typeof notifications.replyToEmail === 'string'
          ? notifications.replyToEmail
          : null,
      scheduledEnabled:
        typeof notifications.scheduledEnabled === 'boolean'
          ? notifications.scheduledEnabled
          : true,
      onTheWayEnabled:
        typeof notifications.onTheWayEnabled === 'boolean'
          ? notifications.onTheWayEnabled
          : true,
      onTheWayMinutesBefore:
        typeof notifications.onTheWayMinutesBefore === 'number'
          ? Math.min(180, Math.max(5, Math.round(notifications.onTheWayMinutesBefore)))
          : 30,
      onTheWayRequirePreviousCompletion:
        typeof notifications.onTheWayRequirePreviousCompletion === 'boolean'
          ? notifications.onTheWayRequirePreviousCompletion
          : true,
      completionEnabled:
        typeof notifications.completionEnabled === 'boolean'
          ? notifications.completionEnabled
          : true,
      failureEnabled:
        typeof notifications.failureEnabled === 'boolean'
          ? notifications.failureEnabled
          : true,
      completionVarianceThresholdMeters:
        typeof notifications.completionVarianceThresholdMeters === 'number'
          ? Math.min(2000, Math.max(25, Math.round(notifications.completionVarianceThresholdMeters)))
          : 250,
    };
  }

  async getCustomerNotificationPolicy(
    organizationId?: string | null,
  ): Promise<CustomerNotificationPolicy> {
    const organization = organizationId
      ? await this.organizations.findOne({ where: { id: organizationId } })
      : null;
    return this.getNotificationConfig(organization);
  }

  private isEventEnabled(
    eventType: NotificationEventType,
    config: CustomerNotificationPolicy,
  ) {
    if (eventType === 'assignment') return config.scheduledEnabled;
    if (eventType === 'en_route' || eventType === 'arriving_soon') return config.onTheWayEnabled;
    if (eventType === 'delivered') return config.completionEnabled;
    if (eventType === 'failed_delivery') return config.failureEnabled;
    return true;
  }

  private buildMessage(
    eventType: NotificationEventType,
    brandName: string,
    trackingUrl?: string | null,
    eta?: string | null,
    reason?: string | null,
  ) {
    const trackingLine = trackingUrl ? ` Track it here: ${trackingUrl}` : '';
    const etaLine = eta ? ` Updated ETA: ${eta}.` : '';
    switch (eventType) {
      case 'assignment':
        return {
          subject: `${brandName}: delivery scheduled`,
          message: `Your ${brandName} delivery has been scheduled.${etaLine}${trackingLine}`,
        };
      case 'en_route':
        return {
          subject: `${brandName}: driver en route`,
          message: `Your ${brandName} driver is on the way.${etaLine}${trackingLine}`,
        };
      case 'arriving_soon':
        return {
          subject: `${brandName}: arriving now`,
          message: `Your ${brandName} driver is arriving now.${trackingLine}`,
        };
      case 'delivered':
        return {
          subject: `${brandName}: delivery completed`,
          message: `Your ${brandName} delivery is complete.${trackingLine}`,
        };
      case 'failed_delivery':
        return {
          subject: `${brandName}: delivery needs attention`,
          message: `We could not complete your ${brandName} delivery.${reason ? ` Reason: ${reason}.` : ''}${trackingLine}`,
        };
      case 'exception':
        return {
          subject: `${brandName}: delivery exception`,
          message: `Your ${brandName} delivery needs attention.${reason ? ` ${reason}.` : ''}${trackingLine}`,
        };
      case 'eta_updated':
      default:
        return {
          subject: `${brandName}: delivery update`,
          message: `Your ${brandName} delivery has an update.${etaLine}${trackingLine}`,
        };
    }
  }

  private async deliverEmail(
    recipient: string,
    subject: string,
    message: string,
    branding: BrandingConfig,
    config: CustomerNotificationPolicy,
  ) {
    const token = this.configService.get<string>('POSTMARK_SERVER_TOKEN');
    const fromAddress =
      this.configService.get<string>('POSTMARK_FROM_EMAIL') ||
      this.configService.get<string>('NOTIFICATION_FROM_EMAIL');

    if (!token || !fromAddress) {
      return {
        provider: 'disabled',
        status: 'SKIPPED' as const,
        failureReason: 'Email provider is not configured',
      };
    }

    try {
      const response = await fetch('https://api.postmarkapp.com/email', {
        method: 'POST',
        signal: AbortSignal.timeout(8_000),
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-postmark-server-token': token,
        },
        body: JSON.stringify({
          From: fromAddress,
          To: recipient,
          Subject: subject,
          TextBody: message,
          ReplyTo: config.replyToEmail || branding.supportEmail || undefined,
        }),
      });
      const payload = (await response.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      if (!response.ok) {
        return {
          provider: 'postmark',
          status: response.status >= 500 ? 'UNKNOWN' as const : 'FAILED' as const,
          failureReason:
            typeof payload.Message === 'string'
              ? payload.Message
              : `Postmark returned ${response.status}`,
        };
      }
      return {
        provider: 'postmark',
        status: typeof payload.MessageID === 'string' ? 'SENT' as const : 'UNKNOWN' as const,
        providerMessageId:
          typeof payload.MessageID === 'string' ? payload.MessageID : null,
        failureReason: typeof payload.MessageID === 'string' ? null : 'Postmark acceptance could not be confirmed',
      };
    } catch {
      return {
        provider: 'postmark',
        status: 'UNKNOWN' as const,
        failureReason: 'Postmark response unavailable; acceptance must be reconciled manually',
      };
    }
  }

  private async deliverSms(recipient: string, message: string) {
    const accountSid = this.configService.get<string>('TWILIO_ACCOUNT_SID');
    const authToken = this.configService.get<string>('TWILIO_AUTH_TOKEN');
    const fromNumber = this.configService.get<string>('TWILIO_FROM_NUMBER');

    if (!accountSid || !authToken || !fromNumber) {
      return {
        provider: 'disabled',
        status: 'SKIPPED' as const,
        failureReason: 'SMS provider is not configured',
      };
    }

    try {
      const body = new URLSearchParams({
        To: recipient,
        From: fromNumber,
        Body: message,
      });
      const response = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`,
        {
          method: 'POST',
          signal: AbortSignal.timeout(8_000),
          headers: {
            authorization: `Basic ${Buffer.from(
              `${accountSid}:${authToken}`,
            ).toString('base64')}`,
            'content-type': 'application/x-www-form-urlencoded',
          },
          body,
        },
      );
      const payload = (await response.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      if (!response.ok) {
        return {
          provider: 'twilio',
          status: response.status >= 500 ? 'UNKNOWN' as const : 'FAILED' as const,
          failureReason:
            typeof payload.message === 'string'
              ? payload.message
              : `Twilio returned ${response.status}`,
        };
      }
      return {
        provider: 'twilio',
        status: typeof payload.sid === 'string' ? 'SENT' as const : 'UNKNOWN' as const,
        providerMessageId:
          typeof payload.sid === 'string' ? payload.sid : null,
        failureReason: typeof payload.sid === 'string' ? null : 'Twilio acceptance could not be confirmed',
      };
    } catch {
      return {
        provider: 'twilio',
        status: 'UNKNOWN' as const,
        failureReason: 'Twilio response unavailable; acceptance must be reconciled manually',
      };
    }
  }

  async getOverview(organizationId: string) {
    if (!organizationId?.trim()) throw new ForbiddenException('Organization scope is required');
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const [sent24h, failed24h, unconfirmed24h, recent] = await Promise.all([
      this.deliveries.count({
        where: {
          ...(organizationId ? { organizationId } : {}),
          status: 'SENT',
          createdAt: MoreThan(since),
        },
      }),
      this.deliveries.count({
        where: {
          ...(organizationId ? { organizationId } : {}),
          status: 'FAILED',
          createdAt: MoreThan(since),
        },
      }),
      this.deliveries.count({
        where: { organizationId, status: In(['UNKNOWN', 'PENDING']), createdAt: MoreThan(since) },
      }),
      this.deliveries.find({
        where: organizationId ? { organizationId } : {},
        order: { createdAt: 'DESC' },
        take: 10,
      }),
    ]);

    return {
      generatedAt: new Date().toISOString(),
      emailProvider: this.getEmailProvider(),
      smsProvider: this.getSmsProvider(),
      sentLast24Hours: sent24h,
      failedLast24Hours: failed24h,
      unconfirmedLast24Hours: unconfirmed24h,
      recentDeliveries: recent,
      controls: {
        emailReady:
          this.getEmailProvider() !== 'disabled' &&
          Boolean(
            this.configService.get('POSTMARK_FROM_EMAIL') ||
              this.configService.get('NOTIFICATION_FROM_EMAIL'),
          ),
        smsReady: this.getSmsProvider() !== 'disabled',
      },
    };
  }

  async list(organizationId?: string, routeId?: string, manager?: EntityManager) {
    return (manager?.getRepository(NotificationDelivery) || this.deliveries).find({
      where: {
        ...(organizationId ? { organizationId } : {}),
        ...(routeId ? { routeId } : {}),
      },
      order: { createdAt: 'DESC' },
      take: 100,
    });
  }

  async notifyCustomer(input: NotifyCustomerInput) {
    if (!input.organizationId?.trim()) {
      throw new ForbiddenException('Organization scope is required for customer notifications');
    }
    const organizationId = input.organizationId;
    const [job, organization] = await Promise.all([
      input.jobId
        ? this.jobs.findOne({
            where: input.organizationId
              ? { id: input.jobId, organizationId: input.organizationId }
              : { id: input.jobId },
          })
        : null,
      input.organizationId
        ? this.organizations.findOne({ where: { id: input.organizationId } })
        : null,
    ]);
    if (!organization) {
      throw new ForbiddenException('Organization is unavailable for customer notifications');
    }
    const customer = input.customerId
      ? await this.customers.findOne({
          where: input.organizationId
            ? { id: input.customerId, organizationId: input.organizationId }
            : { id: input.customerId },
        })
      : job?.customerId
        ? await this.customers.findOne({
            where: input.organizationId
              ? { id: job.customerId, organizationId: input.organizationId }
              : { id: job.customerId },
          })
        : null;

    const branding = this.getOrganizationBranding(organization);
    const notificationConfig = this.getNotificationConfig(organization);
    const brandName = branding.brandName || organization?.name || 'Trovan';
    const composed = this.buildMessage(
      input.eventType,
      brandName,
      input.trackingUrl,
      input.eta,
      input.reason,
    );
    const recipients = [
      {
        channel: 'EMAIL' as const,
        enabled: notificationConfig.emailEnabled,
        recipient:
          (job?.customerEmail || customer?.email || '').trim().toLowerCase(),
      },
      {
        channel: 'SMS' as const,
        enabled: notificationConfig.smsEnabled,
        recipient: (job?.customerPhone || customer?.phone || '').trim(),
      },
    ];

    // Reserve every provider attempt before network I/O. The organization lock
    // serializes this reservation (and one-time dedupe) with staff suspension.
    const { saved, claimedIds } = await this.deliveries.manager.transaction(async (manager) => {
      const lockedOrganization = await manager.getRepository(Organization).findOne({
        where: { id: organizationId }, lock: { mode: 'pessimistic_write' },
      });
      if (!lockedOrganization) throw new ForbiddenException('Organization is unavailable for customer notifications');
      const access = await manager.getRepository(OrganizationServiceAccess).findOne({
        where: { organizationId },
      });
      const deliveryRepo = manager.getRepository(NotificationDelivery);
      const saved: NotificationDelivery[] = [];
      const claimedIds: string[] = [];
      for (const { channel, enabled, recipient } of recipients) {
        const shouldDedupe = input.eventType !== 'eta_updated';
        if (shouldDedupe && input.routeId && input.jobId) {
          const existing = await deliveryRepo.findOne({
            where: { organizationId, routeId: input.routeId, jobId: input.jobId,
              eventType: input.eventType, channel },
          });
          if (existing) {
            saved.push(existing);
            continue;
          }
        }
        const skipReason = access?.status === 'suspended'
          ? 'Customer service is suspended'
          : input.expectedServiceAccessVersion !== undefined &&
              input.expectedServiceAccessVersion !== (access?.version ?? 0)
            ? 'Customer service state changed before notification reservation'
          : !this.isEventEnabled(input.eventType, notificationConfig)
            ? `${input.eventType} notifications are disabled`
            : !enabled
              ? `${channel} notifications are disabled`
              : !recipient
                ? `Missing ${channel.toLowerCase()} recipient`
                : null;
        const delivery = deliveryRepo.create({
          organizationId,
          routeId: input.routeId || null,
          routeRunStopId: input.routeRunStopId || null,
          jobId: input.jobId || null,
          customerId: customer?.id || input.customerId || null,
          eventType: input.eventType,
          channel,
          recipient: recipient || `${channel.toLowerCase()}-missing`,
          provider:
            channel === 'EMAIL'
              ? this.getEmailProvider()
              : this.getSmsProvider(),
          status: skipReason ? 'SKIPPED' : 'UNKNOWN',
          subject: channel === 'EMAIL' ? composed.subject : null,
          message: composed.message,
          trackingUrl: input.trackingUrl || null,
          metadata: {
            brandName,
            supportEmail: branding.supportEmail,
            supportPhone: branding.supportPhone,
            serviceAccessVersion: access?.version ?? 0,
          },
          failureReason: skipReason || 'Provider outcome not yet confirmed',
        });
        const persisted = await deliveryRepo.save(delivery);
        saved.push(persisted);
        if (!skipReason) claimedIds.push(persisted.id);
      }
      return { saved, claimedIds };
    });

    for (const id of claimedIds) {
      const completed = await this.deliveries.manager.transaction(async (manager) => {
        // A read lock lasts through the bounded provider call. Suspension takes
        // the write lock, so no send can start after suspension commits.
        const lockedOrganization = await manager.getRepository(Organization).findOne({
          where: { id: organizationId }, lock: { mode: 'pessimistic_read' },
        });
        const access = lockedOrganization
          ? await manager.getRepository(OrganizationServiceAccess).findOne({ where: { organizationId } })
          : null;
        const deliveryRepo = manager.getRepository(NotificationDelivery);
        const delivery = await deliveryRepo.findOne({ where: { id, organizationId } });
        if (!delivery) throw new ForbiddenException('Notification attempt is unavailable');
        if (delivery.status !== 'UNKNOWN') return delivery;
        if (!lockedOrganization || access?.status === 'suspended' ||
          (access?.version ?? 0) !== delivery.metadata.serviceAccessVersion) {
          delivery.status = 'SKIPPED';
          delivery.failureReason = 'Customer service state changed before provider send';
          return deliveryRepo.save(delivery);
        }
        const result = delivery.channel === 'EMAIL'
          ? await this.deliverEmail(delivery.recipient, composed.subject, composed.message,
            branding, notificationConfig)
          : await this.deliverSms(delivery.recipient, composed.message);
        delivery.provider = result.provider;
        delivery.status = result.status;
        delivery.providerMessageId = 'providerMessageId' in result ? result.providerMessageId || null : null;
        delivery.failureReason = 'failureReason' in result ? result.failureReason || null : null;
        if (result.status === 'SENT') delivery.sentAt = new Date();
        return deliveryRepo.save(delivery);
      });
      const index = saved.findIndex((delivery) => delivery.id === id);
      saved[index] = completed;
    }

    this.logger.log(
      `Notification event ${input.eventType} returned ${saved.length} delivery records`,
    );
    return saved;
  }
}
