import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { createHash, randomUUID } from 'node:crypto';
import { isUUID } from 'class-validator';
import { DataSource } from 'typeorm';
import { AuditLog } from '../../common/audit/audit-log.entity';
import { AuthSession } from '../auth/entities/auth-session.entity';
import { assertWorkosSessionAllowed } from '../auth/workos-revocation.util';
import { ProofArtifact } from '../dispatch/entities/proof-artifact.entity';
import { ProofUploadIntent, proofUploadIntentOwnershipValid } from '../dispatch/entities/proof-upload-intent.entity';
import { ProofStorageService, type ProofObjectReference } from '../dispatch/services/proof-storage.service';
import { AppUser } from '../organizations/entities/app-user.entity';
import { Organization } from '../organizations/entities/organization.entity';
import { SettleProofUploadIntentDto } from './dto/settle-proof-upload-intent.dto';

const MINIMUM_SETTLEMENT_AGE_MS = 60 * 60_000;
const SAFE_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

type StaffActor = { userId: string; organizationId: string; sessionId: string };

@Injectable()
export class StaffProofReconciliationService {
  constructor(
    @InjectDataSource() private readonly database: DataSource,
    private readonly config: ConfigService,
    private readonly storage: ProofStorageService,
  ) {}

  async settle(
    intentId: string,
    actor: StaffActor,
    dto: SettleProofUploadIntentDto,
    requestId?: string,
  ) {
    if (this.config.get<string>('TROVAN_PROOF_RECONCILIATION_ENABLED') !== 'true') {
      throw new ForbiddenException('Proof reconciliation is disabled');
    }
    const operatorOrganizationId = this.config.get<string>('TROVAN_OPERATOR_ORGANIZATION_ID')?.trim();
    if (!operatorOrganizationId || actor?.organizationId !== operatorOrganizationId ||
      !isUUID(actor.userId) || !isUUID(actor.sessionId)) {
      throw new ForbiddenException('Trovan operator access required');
    }
    const allowed = new Set((this.config.get<string>('TROVAN_PROOF_CLEANUP_WORKOS_USER_IDS') || '')
      .split(',').map(value => value.trim()).filter(Boolean));
    const user = await this.database.getRepository(AppUser).findOne({ where: { id: actor.userId } });
    if (!user?.isActive || user.authProvider !== 'workos' || !user.externalId || !allowed.has(user.externalId)) {
      throw new ForbiddenException('Approved WorkOS proof-cleanup operator required');
    }
    const rawReason = typeof dto?.reason === 'string' ? dto.reason : '';
    const reason = rawReason.trim();
    if (!/^[0-9a-f]{64}$/.test(dto?.expectedUriSha256 || '') ||
      !['present', 'absent'].includes(dto?.expectedPresence) ||
      reason.length < 20 || reason.length > 500 || /[\u0000-\u001f\u007f]/.test(rawReason)) {
      throw new BadRequestException('A reviewed URI hash, presence, and reason are required');
    }
    const initial = await this.database.getRepository(ProofUploadIntent).findOne({ where: { id: intentId } });
    if (!initial || initial.organizationId === operatorOrganizationId) {
      throw new NotFoundException('Pending proof upload not found');
    }

    // A provider delete cannot roll back with a database transaction. Commit
    // an attribution record before acquiring locks or touching storage; a
    // later failed eligibility check remains an auditable attempt, not success.
    const correlationId = typeof requestId === 'string' && SAFE_REQUEST_ID.test(requestId)
      ? requestId : randomUUID();
    const attemptAudit = await this.database.getRepository(AuditLog).save({
      organizationId: initial.organizationId,
      actorId: actor.userId,
      actorType: 'trovan_operator',
      entityType: 'proof_upload_intent',
      entityId: intentId,
      action: 'proof-upload-intent.settle_attempt',
      source: 'staff_operations',
      newValue: { expectedUriSha256: dto.expectedUriSha256, expectedPresence: dto.expectedPresence,
        reason, requestId: correlationId, actorSessionId: actor.sessionId },
    });

    return this.database.transaction(async manager => {
      // Uploads acquire this organization lock before the intent lock and provider call.
      // This order prevents a paused producer from writing after cleanup settles.
      const organization = await manager.getRepository(Organization).findOne({
        where: { id: initial.organizationId }, lock: { mode: 'pessimistic_write' },
      });
      if (!organization) throw new NotFoundException('Organization not found');
      // Match the staff-write lock order: customer, operator, then originating
      // login. A revocation that committed while cleanup waited must deny the
      // irreversible provider delete; a later revocation waits for cleanup.
      const currentUser = await manager.getRepository(AppUser).findOne({
        where: { id: actor.userId }, lock: { mode: 'pessimistic_read' },
      });
      const operatorAllowed = new Set((this.config.get<string>('TROVAN_OPERATOR_WORKOS_USER_IDS') || '')
        .split(',').map(value => value.trim()).filter(Boolean));
      if (!currentUser?.isActive || currentUser.authProvider !== 'workos' ||
        !currentUser.externalId || !operatorAllowed.has(currentUser.externalId) ||
        !allowed.has(currentUser.externalId)) {
        throw new ForbiddenException('Approved WorkOS proof-cleanup operator required');
      }
      const session = await manager.getRepository(AuthSession).findOne({
        where: { id: actor.sessionId, userId: actor.userId },
        lock: { mode: 'pessimistic_read' },
      });
      if (!session || session.revokedAt || session.authProvider !== 'workos' ||
        session.organizationId !== operatorOrganizationId) {
        throw new UnauthorizedException('Staff login has expired');
      }
      await assertWorkosSessionAllowed(manager, session, currentUser);
      const intentRepository = manager.getRepository(ProofUploadIntent);
      const intent = await intentRepository.findOne({
        where: { id: intentId }, lock: { mode: 'pessimistic_write' },
      });
      if (!intent || intent.organizationId !== organization.id || intent.status !== 'pending') {
        throw new ConflictException('Proof upload changed; review it again');
      }
      if (!proofUploadIntentOwnershipValid(intent)) {
        throw new ConflictException('Proof upload ownership requires investigation');
      }
      const uriSha256 = createHash('sha256').update(intent.storageUri).digest('hex');
      if (uriSha256 !== dto.expectedUriSha256) {
        throw new ConflictException('Proof upload identity changed; review it again');
      }
      const serverTime = await manager.query('SELECT CURRENT_TIMESTAMP AS now');
      const now = new Date(serverTime?.[0]?.now);
      if (!Number.isFinite(now.getTime()) || intent.createdAt.getTime() > now.getTime() - MINIMUM_SETTLEMENT_AGE_MS) {
        throw new ConflictException('Proof upload is too recent to settle');
      }
      if (await manager.getRepository(ProofArtifact).findOne({ where: { uri: intent.storageUri } })) {
        throw new ConflictException('Proof upload has a database reference');
      }
      const scope = { organizationId: intent.organizationId, routeRunStopId: intent.routeRunStopId };
      const object: ProofObjectReference = {
        uri: intent.storageUri,
        metadata: { storageProvider: intent.storageProvider, storageBucket: intent.storageBucket || undefined,
          storageKey: intent.storageKey },
      };
      let presence: 'present' | 'absent';
      try {
        presence = await this.storage.checkProofObjectPresence(object, scope);
      } catch {
        throw new ServiceUnavailableException('Proof storage check is unavailable; intent remains pending');
      }
      if (presence !== dto.expectedPresence) {
        throw new ConflictException('Proof storage presence changed; review it again');
      }
      if (presence === 'present') {
        try {
          await this.storage.deleteProofFile(object, scope);
          if (await this.storage.checkProofObjectPresence(object, scope) !== 'absent') {
            throw new Error('Provider did not confirm absence');
          }
        } catch {
          throw new ServiceUnavailableException('Proof cleanup could not be confirmed; intent remains pending');
        }
      }
      intent.status = 'cleaned';
      intent.settledAt = now;
      await intentRepository.save(intent);
      await manager.getRepository(AuditLog).save({
        organizationId: intent.organizationId,
        actorId: actor.userId,
        actorType: 'trovan_operator',
        entityType: 'proof_upload_intent',
        entityId: intent.id,
        action: 'proof-upload-intent.settle',
        source: 'staff_operations',
        previousValue: { status: 'pending', providerPresence: presence, uriSha256 },
        newValue: { status: 'cleaned', providerPresence: 'absent', deleted: presence === 'present',
          reason, requestId: correlationId, actorSessionId: actor.sessionId, attemptAuditId: attemptAudit.id },
      });
      return { attemptId: intent.id, status: 'cleaned', deleted: presence === 'present',
        providerObjectPresence: 'absent', settledAt: now };
    });
  }
}
