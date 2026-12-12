import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AppUser } from '../organizations/entities/app-user.entity';

/**
 * Marketing and delivery data belong to Trovan, not to a customer tenant.
 * Both the internal organization and immutable WorkOS identity must be approved
 * by server configuration; tenant membership roles never grant this access.
 */
@Injectable()
export class PlatformOperatorGuard implements CanActivate {
  constructor(
    private readonly config: ConfigService,
    @InjectRepository(AppUser) private readonly users: Repository<AppUser>,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const user = context.switchToHttp().getRequest().user as
      | { userId?: string; organizationId?: string; authProvider?: string; authAudience?: string }
      | undefined;
    if (!user?.userId || !user.organizationId) {
      throw new UnauthorizedException('Authenticated operator session required');
    }

    const operatorOrganizationId = this.config.get<string>('TROVAN_OPERATOR_ORGANIZATION_ID')?.trim();
    const approvedWorkosIds = new Set(
      (this.config.get<string>('TROVAN_OPERATOR_WORKOS_USER_IDS') || '')
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean),
    );
    if (!operatorOrganizationId || !approvedWorkosIds.size || user.organizationId !== operatorOrganizationId) {
      throw new ForbiddenException('Trovan operator access required');
    }
    if (user.authProvider !== 'workos' || user.authAudience !== 'staff') {
      throw new ForbiddenException('Trovan staff sign-in required');
    }

    const currentUser = await this.users.findOne({ where: { id: user.userId } });
    if (
      !currentUser?.isActive ||
      currentUser.authProvider !== 'workos' ||
      !currentUser.externalId ||
      !approvedWorkosIds.has(currentUser.externalId)
    ) {
      throw new ForbiddenException('Trovan operator access required');
    }
    return true;
  }
}
