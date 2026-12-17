import { BadRequestException, Controller, Headers, HttpCode, Post, RawBodyRequest, Req, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { createHmac, timingSafeEqual } from 'crypto';
import type { Request } from 'express';
import { IsNull, Repository } from 'typeorm';
import { Public } from '../../common/decorators/public.decorator';
import { AppUser } from '../organizations/entities/app-user.entity';
import { AuthSession } from './entities/auth-session.entity';
import { WorkosRevocation } from './entities/workos-revocation.entity';

// WorkOS signs timestamp + '.' + the exact UTF-8 request body. Do not reserialize it.
export function verifyWorkosSignature(raw: Buffer, header: string, secret: string, now = Date.now()) {
  const match = /^t=(\d{10,16}),\s*v1=([a-fA-F0-9]{64})$/.exec(header);
  if (!match || !Number.isSafeInteger(Number(match[1])) || Math.abs(now - Number(match[1])) > 180_000) {
    throw new UnauthorizedException('Invalid WorkOS signature');
  }
  const expected = createHmac('sha256', secret).update(match[1]).update('.').update(raw).digest();
  if (!timingSafeEqual(expected, Buffer.from(match[2], 'hex'))) throw new UnauthorizedException('Invalid WorkOS signature');
}

const validId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);

@Controller('auth/workos')
export class WorkosWebhookController {
  constructor(private readonly config: ConfigService, @InjectRepository(AuthSession) private readonly sessions: Repository<AuthSession>) {}

  @Public()
  @Post('webhook')
  @HttpCode(200)
  async receive(@Req() req: RawBodyRequest<Request>, @Headers('workos-signature') signature?: string) {
    const secret = this.config.get<string>('WORKOS_WEBHOOK_SECRET');
    if (!secret) throw new ServiceUnavailableException('WorkOS event receiver is not configured');
    if (!Buffer.isBuffer(req.rawBody) || req.rawBody.length > 65_536 || !signature || signature.length > 256) {
      throw new BadRequestException('Invalid WorkOS event');
    }
    verifyWorkosSignature(req.rawBody, signature, secret);
    let event: any;
    try { event = JSON.parse(req.rawBody.toString('utf8')); } catch { throw new BadRequestException('Invalid WorkOS event'); }
    if (!event || !validId(event.id) || !Number.isFinite(Date.parse(event.created_at))) throw new BadRequestException('Invalid WorkOS event');
    const clientId = event.context?.client_id;
    // Customer and staff are separate applications in the same WorkOS environment.
    // A signed revocation from either application must reach the durable deny list.
    const allowedClientIds = [
      this.config.get<string>('WORKOS_CLIENT_ID'),
      this.config.get<string>('STAFF_WORKOS_CLIENT_ID'),
    ].filter((id): id is string => Boolean(id?.trim()));
    if (clientId !== undefined && (typeof clientId !== 'string' || !allowedClientIds.includes(clientId))) {
      throw new UnauthorizedException('Unexpected WorkOS client');
    }
    // Creation, role changes and reactivation never grant Trovan authority through this endpoint.
    if (!['session.revoked', 'user.deleted'].includes(event.event)) return { accepted: true };
    if (!validId(event.data?.id)) throw new BadRequestException('Invalid WorkOS subject');
    const kind = event.event === 'session.revoked' ? 'session' : 'user';
    await this.sessions.manager.transaction(async manager => {
      await manager.getRepository(WorkosRevocation).createQueryBuilder().insert().values({
        kind, subjectId: event.data.id, eventId: event.id, occurredAt: new Date(event.created_at),
      }).orIgnore().execute();
      if (kind === 'session') {
        await manager.getRepository(AuthSession).update({ authProvider: 'workos', providerSessionId: event.data.id, revokedAt: IsNull() }, { revokedAt: new Date() });
      } else {
        const users = manager.getRepository(AppUser);
        const user = await users.findOne({ where: { authProvider: 'workos', externalId: event.data.id } });
        if (user) {
          await users.update({ id: user.id, authProvider: 'workos', externalId: event.data.id }, { isActive: false });
          await manager.getRepository(AuthSession).update({ userId: user.id, authProvider: 'workos', revokedAt: IsNull() }, { revokedAt: new Date() });
        }
      }
    });
    return { accepted: true };
  }
}
