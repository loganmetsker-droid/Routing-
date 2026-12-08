import { createHash, randomUUID } from 'node:crypto';
import { Injectable, Logger, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, MoreThan, Repository } from 'typeorm';
import { CreateMarketingLeadDto } from './dto/create-marketing-lead.dto';
import {
  MarketingLead,
  MarketingLeadStatus,
} from './entities/marketing-lead.entity';
import { AuditService } from '../../common/audit/audit.service';
import { AuditLog } from '../../common/audit/audit-log.entity';

const DUPLICATE_WINDOW_MS = 10 * 60 * 1000;
const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

type LeadStatusActor = {
  actorId: string;
  actorSessionId: string;
  operatorOrganizationId: string;
  requestId?: string;
};

@Injectable()
export class MarketingLeadsService {
  private readonly logger = new Logger(MarketingLeadsService.name);

  constructor(
    @InjectRepository(MarketingLead)
    private readonly leads: Repository<MarketingLead>,
    private readonly config: ConfigService,
    private readonly audit?: AuditService,
  ) {}

  async create(dto: CreateMarketingLeadDto) {
    if (dto.website?.trim()) {
      return { id: 'accepted', duplicate: false, notificationStatus: 'skipped' as const };
    }

    const leadInput = {
      name: dto.name,
      workEmail: dto.workEmail,
      company: dto.company,
      fleetSize: dto.fleetSize,
      exactFleetSize: dto.exactFleetSize ?? null,
      requestType: dto.requestType,
      notes: dto.notes || null,
      source: dto.source || 'trytrovan.com',
      pagePath: dto.pagePath || null,
    };
    // Email is public, unverified input. Serialize only its short database
    // dedup check; never treat a different request from that email as a repeat.
    const emailLock = createHash('sha256').update(dto.workEmail).digest();
    const outcome = await this.leads.manager.transaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock($1::integer, $2::integer)', [
        emailLock.readInt32BE(0), emailLock.readInt32BE(4),
      ]);
      const leads = manager.getRepository(MarketingLead);
      const existing = await leads.findOne({
        where: {
          ...leadInput,
          exactFleetSize: leadInput.exactFleetSize ?? IsNull(),
          notes: leadInput.notes ?? IsNull(),
          pagePath: leadInput.pagePath ?? IsNull(),
          status: 'new',
          createdAt: MoreThan(new Date(Date.now() - DUPLICATE_WINDOW_MS)),
        },
        order: { createdAt: 'DESC' },
      });
      if (existing && existing.notificationStatus !== 'failed') {
        return { kind: 'duplicate' as const, lead: existing };
      }
      const lead = await leads.save(leads.create({
        ...leadInput,
        status: 'new',
        notificationStatus: 'pending',
      }));
      return { kind: 'created' as const, lead };
    });
    if (outcome.kind === 'duplicate') {
      return {
        id: outcome.lead.id,
        duplicate: true,
        notificationStatus: outcome.lead.notificationStatus,
      };
    }

    const lead = outcome.lead;
    await this.notifyOperator(lead);
    this.audit?.record({
      actorId: 'public-site',
      actorType: 'integration',
      entityType: 'marketing_lead',
      entityId: lead.id,
      action: 'pilot.funnel.lead-submitted',
      source: 'integration',
      newValue: {
        requestType: lead.requestType,
        source: lead.source,
        notificationStatus: lead.notificationStatus,
      },
    });
    return {
      id: lead.id,
      duplicate: false,
      notificationStatus: lead.notificationStatus,
    };
  }

  list(status?: MarketingLeadStatus) {
    return this.leads.find({
      where: status ? { status } : undefined,
      order: { createdAt: 'DESC' },
      take: 250,
    });
  }

  async updateStatus(id: string, status: MarketingLeadStatus, actor: LeadStatusActor) {
    if (!actor?.actorId || !actor.actorSessionId || !actor.operatorOrganizationId) {
      throw new UnauthorizedException('Verified staff login required');
    }
    return this.leads.manager.transaction(async (manager) => {
      const leads = manager.getRepository(MarketingLead);
      const lead = await leads.findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
      if (!lead) throw new NotFoundException('Lead not found');
      if (lead.status === status) return lead;

      const previousStatus = lead.status;
      lead.status = status;
      const saved = await leads.save(lead);
      await manager.getRepository(AuditLog).save({
        organizationId: actor.operatorOrganizationId,
        actorId: actor.actorId,
        actorType: 'trovan_operator',
        entityType: 'marketing_lead',
        entityId: id,
        action: 'marketing_lead.status_changed',
        source: 'marketing_leads',
        previousValue: { status: previousStatus },
        newValue: {
          status,
          actorSessionId: actor.actorSessionId,
          requestId: actor.requestId && SAFE_REQUEST_ID.test(actor.requestId) ? actor.requestId : randomUUID(),
        },
      });
      return saved;
    });
  }

  private async notifyOperator(lead: MarketingLead) {
    const token = this.config.get<string>('POSTMARK_SERVER_TOKEN');
    const from = this.config.get<string>('LEAD_INTAKE_FROM_EMAIL');
    const to = this.config.get<string>('LEAD_INTAKE_EMAIL');

    if (!token || !from || !to) {
      lead.notificationStatus = 'skipped';
      lead.notificationError = 'Operator email is not configured';
      await this.leads.save(lead);
      return;
    }

    try {
      const response = await fetch('https://api.postmarkapp.com/email', {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'X-Postmark-Server-Token': token,
        },
        body: JSON.stringify({
          From: from,
          To: to,
          ReplyTo: lead.workEmail,
          Subject: `Trovan ${lead.requestType}: ${lead.company}`,
          Tag: 'trovan-lead-intake',
          Metadata: { trovanLeadId: lead.id },
          TextBody: [
            `Name: ${lead.name}`,
            `Email: ${lead.workEmail}`,
            `Company: ${lead.company}`,
            `Fleet: ${lead.exactFleetSize || lead.fleetSize}`,
            `Request: ${lead.requestType}`,
            lead.pagePath ? `Page: ${lead.pagePath}` : '',
            lead.notes ? `Notes: ${lead.notes}` : '',
            `Lead ID: ${lead.id}`,
          ].filter(Boolean).join('\n'),
          MessageStream: 'outbound',
        }),
        signal: AbortSignal.timeout(8_000),
      });
      const receipt = (await response.json().catch(() => null)) as {
        ErrorCode?: number;
        MessageID?: string;
        Message?: string;
      } | null;
      if (
        !response.ok ||
        receipt?.ErrorCode !== 0 ||
        !receipt?.MessageID
      ) {
        throw new Error(
          `Postmark returned ${response.status}${receipt?.Message ? `: ${receipt.Message}` : ''}`,
        );
      }
      lead.notificationStatus = 'sent';
      lead.notificationError = null;
      lead.notificationMessageId = receipt.MessageID;
    } catch (error) {
      lead.notificationStatus = 'failed';
      lead.notificationError = 'Operator notification failed';
      this.logger.error(
        `Lead ${lead.id} persisted but operator notification failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }
    await this.leads.save(lead);
  }
}
