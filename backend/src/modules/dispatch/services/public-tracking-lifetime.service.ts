import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PublicTrackingLink } from '../entities/public-tracking-link.entity';
import { Route, RouteStatus } from '../entities/route.entity';
import { Organization } from '../../organizations/entities/organization.entity';
import { OrganizationServiceAccess } from '../../organizations/entities/organization-service-access.entity';
import type { PublicTrackingResponse } from '../dispatch.types';

export type TrackingClaims = { routeId?: string; organizationId?: string | null; linkId?: string; exp?: number };
type Presenter = (route: Route, live: boolean) => Promise<PublicTrackingResponse>;
export class TimedNoticeIneligibleError extends Error {
  constructor() { super('Timed notification no longer eligible'); }
}
export class NoticeServiceVersionChangedError extends Error {
  constructor() { super('Customer service changed before route notification'); }
}
const terminal = (route: Route) =>
  ['completed', 'cancelled'].includes(route.status) ? route.status :
    ['completed', 'cancelled'].includes(route.workflowStatus) ? route.workflowStatus :
      route.completedAt ? 'completed' : route.deletedAt ? 'unavailable' : null;

// Summary data is an allowlist, not a stored active response containing location.
export function statusSummary(value: PublicTrackingResponse): PublicTrackingResponse {
  return {
    ok: true, organization: value.organization,
    routeRun: {
      id: 'public-route', status: value.routeRun.status,
      workflowStatus: value.routeRun.workflowStatus, completedAt: value.routeRun.completedAt,
      vehicleId: null,
    },
    stops: [], vehicle: null, latestTelemetry: null, expiresAt: value.expiresAt,
    locationSharing: { state: 'summary', reason: 'unavailable' },
  };
}

@Injectable()
export class PublicTrackingLifetimeService {
  constructor(@InjectRepository(PublicTrackingLink) private readonly links: Repository<PublicTrackingLink>) {}

  async issue(routeId: string, organizationId: string, expiresAt: Date, present: Presenter,
    options: { automaticTimedNotice?: boolean; expectedServiceAccessVersion?: number } = {}) {
    return this.links.manager.transaction(async manager => {
      // Lock order shared with suspension: organization, route, then link.
      const organization = await manager.getRepository(Organization).findOne({
        where: { id: organizationId }, lock: { mode: 'pessimistic_read' },
      });
      if (!organization) throw new BadRequestException('Tracking route is unavailable');
      const access = await manager.getRepository(OrganizationServiceAccess).findOneBy({ organizationId });
      if (options.expectedServiceAccessVersion !== undefined &&
        (access?.status === 'suspended' ||
          options.expectedServiceAccessVersion !== (access?.version ?? 0))) {
        throw new NoticeServiceVersionChangedError();
      }
      if (access?.status === 'suspended') {
        if (options.automaticTimedNotice) throw new TimedNoticeIneligibleError();
        throw new BadRequestException('Tracking route is unavailable');
      }
      const route = await manager.getRepository(Route).findOne({
        where: { id: routeId, organizationId }, lock: { mode: 'pessimistic_read' },
      });
      if (!route) throw new BadRequestException('Tracking route is unavailable');
      // The scheduler's earlier eligibility read can race with a suspension
      // and reactivation. Recheck the cutoff under the issuance lock.
      if (options.automaticTimedNotice && access && access.version > 0 &&
        (!route.createdAt || !access.changedAt ||
          new Date(route.createdAt).getTime() <= new Date(access.changedAt).getTime())) {
        throw new TimedNoticeIneligibleError();
      }
      const summary = statusSummary(await present(route, false));
      const reason = terminal(route);
      if (reason && ['completed', 'cancelled'].includes(reason)) {
        summary.routeRun.status = reason;
        summary.routeRun.workflowStatus = reason;
      }
      const link = await manager.getRepository(PublicTrackingLink).save({
        routeId, organizationId, vehicleId: route.vehicleId || null, driverId: route.driverId || null,
        expiresAt, summary, stopReason: reason, locationStoppedAt: reason ? new Date() : null,
      });
      // Notification recipients must come from this same locked route snapshot.
      // A detached caller route can predate a committed stop move; a later move
      // freezes this link through the route-change trigger before it is read.
      return { link, recipientJobIds: Array.isArray(route.jobIds) ? [...route.jobIds] : [],
        serviceAccessVersion: access?.version ?? 0 };
    });
  }

  async read(claims: TrackingClaims, present: Presenter): Promise<PublicTrackingResponse> {
    if (!claims.exp || claims.exp * 1000 <= Date.now()) throw new BadRequestException('Tracking link expired');
    // Stateless links cannot be durably revoked across reactivation.
    if (!claims.linkId) throw new BadRequestException('Tracking link expired or unavailable');
    if (!claims.organizationId || !/^[0-9a-f-]{36}$/i.test(claims.linkId)) throw new BadRequestException('Invalid tracking token');
    return this.links.manager.transaction(async manager => {
      // Suspension takes the organization write lock before updating links.
      // Keep the read lock through presentation so suspension waits for any
      // in-flight response, then later reads observe the committed stop.
      const organization = await manager.getRepository(Organization).findOne({
        where: { id: claims.organizationId }, lock: { mode: 'pessimistic_read' },
      });
      if (!organization) throw new BadRequestException('Tracking link expired or unavailable');
      const access = await manager.getRepository(OrganizationServiceAccess).findOneBy({ organizationId: claims.organizationId });
      if (access?.status === 'suspended') throw new BadRequestException('Tracking link expired or unavailable');
      const route = await manager.getRepository(Route).findOne({
        where: { id: claims.routeId, organizationId: claims.organizationId },
        lock: { mode: 'pessimistic_read' },
      });
      const link = await manager.getRepository(PublicTrackingLink).findOne({
        where: { id: claims.linkId, routeId: claims.routeId, organizationId: claims.organizationId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!link || link.expiresAt.getTime() <= Date.now()) throw new BadRequestException('Tracking link expired or unavailable');
      if (link.stopReason === 'service_suspended') throw new BadRequestException('Tracking link expired or unavailable');
      let reason = link.stopReason;
      if (!link.locationStoppedAt) {
        reason = !route ? 'unavailable' : terminal(route);
        if (route && ((route.vehicleId || null) !== link.vehicleId || (route.driverId || null) !== link.driverId)) reason = 'reassigned';
        if (!reason && route?.vehicleId && route.actualStart) {
          const competing = await manager.getRepository(Route).createQueryBuilder('route')
            .where('route.vehicle_id = :vehicleId AND route.id <> :id', { vehicleId: route.vehicleId, id: route.id })
            .andWhere('(route.status = :active OR route.actual_start >= :started)', { active: 'in_progress', started: route.actualStart }).getCount();
          if (competing) reason = 'journey_changed';
        }
        if (reason) {
          link.locationStoppedAt = new Date(); link.stopReason = reason;
          if (route && ['completed', 'cancelled'].includes(reason)) {
            link.summary.routeRun.status = reason;
            link.summary.routeRun.completedAt = route.completedAt?.toISOString() || null;
          }
          await manager.getRepository(PublicTrackingLink).save(link);
        }
      }
      if (link.locationStoppedAt || !route) return {
        ...statusSummary(link.summary), expiresAt: link.expiresAt.toISOString(),
        locationSharing: { state: 'summary', reason: reason || 'unavailable' },
      };
      const live = route.status === RouteStatus.IN_PROGRESS && !!route.actualStart && !!route.vehicleId;
      const response = await present(route, live);
      // No stale, future or pre-journey coordinates; no guessed (0,0) position.
      const point = response.latestTelemetry;
      const pointAt = point ? Date.parse(point.timestamp) : NaN;
      if (!live || !point || !Number.isFinite(pointAt) || !Number.isFinite(point.latitude) || !Number.isFinite(point.longitude)
        || Math.abs(point.latitude) > 90 || Math.abs(point.longitude) > 180
        || pointAt < route.actualStart!.getTime() || pointAt > Date.now() || Date.now() - pointAt > 5 * 60_000) {
        response.latestTelemetry = null;
      }
      response.locationSharing = { state: live ? 'active' : 'pending', reason: live ? null : 'not_started' };
      response.expiresAt = link.expiresAt.toISOString();
      link.summary = statusSummary(response);
      await manager.getRepository(PublicTrackingLink).save(link);
      return response;
    });
  }

  async revoke(routeId: string, organizationId: string) {
    await this.links.createQueryBuilder().update().set({ locationStoppedAt: new Date(), stopReason: 'revoked' })
      .where('route_id = :routeId AND organization_id = :organizationId AND location_stopped_at IS NULL', { routeId, organizationId }).execute();
    return { ok: true };
  }
}
