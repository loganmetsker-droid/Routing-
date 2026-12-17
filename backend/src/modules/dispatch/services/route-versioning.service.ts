import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, Repository } from 'typeorm';
import { Route } from '../entities/route.entity';
import { RouteVersion } from '../entities/route-version.entity';
import { DispatchEventsService } from './dispatch-events.service';
import { DispatchPresentationService } from './dispatch-presentation.service';
import type { DispatchActorContext } from '../dispatch.types';
import { assertRouteOperationallyVerified, hasVerifiedRoadNetworkRouteEvidence } from '../route-quality';
import { cargoBlocker } from '../operational-cargo';
import { Job } from '../../jobs/entities/job.entity';

@Injectable()
export class RouteVersioningService {
  constructor(
    @InjectRepository(Route)
    private readonly routeRepository: Repository<Route>,
    @InjectRepository(RouteVersion)
    private readonly routeVersionRepository: Repository<RouteVersion>,
    private readonly dispatchEvents: DispatchEventsService,
    private readonly routePresentation: DispatchPresentationService,
  ) {}

  private getActorLabel(actor?: DispatchActorContext | null) {
    if (!actor) return null;
    return actor.email || actor.userId || null;
  }

  private getActorUserId(actor?: DispatchActorContext | null) {
    return actor?.userId || null;
  }

  buildRouteVersionMetadata(
    version: Pick<RouteVersion, 'id' | 'versionNumber' | 'status' | 'publishedAt'>,
    extras: Record<string, unknown> = {},
  ) {
    return {
      versionId: version.id,
      versionNumber: version.versionNumber,
      status: version.status,
      publishedAt: version.publishedAt?.toISOString() || null,
      ...extras,
    };
  }

  async getNextRouteVersionNumber(routeId: string, organizationId?: string | null, manager?: EntityManager) {
    const latest = await (manager?.getRepository(RouteVersion) || this.routeVersionRepository).findOne({
      where: {
        routeId,
        ...(organizationId ? { organizationId } : {}),
      } as any,
      order: { versionNumber: 'DESC' },
    });
    return (latest?.versionNumber || 0) + 1;
  }

  async seedPublishedRouteVersion(
    route: Route,
    actor?: DispatchActorContext,
    manager?: EntityManager,
    backfill = false,
  ) {
    assertRouteOperationallyVerified(route.routeData);
    const routeRepository = manager?.getRepository(Route) || this.routeRepository;
    const routeVersionRepository = manager?.getRepository(RouteVersion) || this.routeVersionRepository;

    const existingVersion = await routeVersionRepository.findOne({
      where: {
        routeId: route.id,
        ...(route.organizationId ? { organizationId: route.organizationId } : {}),
      } as any,
      order: { versionNumber: 'DESC' },
    });

    if (existingVersion) {
      return existingVersion;
    }

    // Historical routes may have road evidence but no verified load. Preserve
    // their editable history without minting a published version on a read.
    const ids = [...new Set(route.jobIds || [])];
    const jobs = manager && route.organizationId && ids.length ? await manager.getRepository(Job).find({
      where: { organizationId: route.organizationId, id: In(ids) },
      order: { id: 'ASC' }, lock: { mode: 'pessimistic_read' },
    }) : [];
    const publishable = !!ids.length && jobs.length === ids.length &&
      jobs.every((job) => !cargoBlocker(job, route.routeData?.cargoInputs));
    if (!publishable && !backfill) throw new BadRequestException('CARGO_CONFIRMATION_REQUIRED');
    const version = routeVersionRepository.create({
      routeId: route.id,
      organizationId: route.organizationId || null,
      versionNumber: 1,
      status: publishable ? 'PUBLISHED' : 'DRAFT',
      snapshot: this.routePresentation.buildRouteVersionSnapshot(route),
      createdByUserId: this.getActorUserId(actor),
      publishedByUserId: publishable ? this.getActorUserId(actor) : null,
      publishedAt: publishable ? new Date() : null,
    });
    const saved = await routeVersionRepository.save(version);
    route.routeData = {
      ...(route.routeData || {}),
      route_version: this.buildRouteVersionMetadata(saved),
    };
    await routeRepository.save(route);
    return saved;
  }

  async ensureRouteVersionBackfill(
    route: Route,
    actor?: DispatchActorContext,
    manager?: EntityManager,
  ): Promise<RouteVersion> {
    const routeRepository = manager?.getRepository(Route) || this.routeRepository;
    const routeVersionRepository = manager?.getRepository(RouteVersion) || this.routeVersionRepository;
    const existingVersion = await routeVersionRepository.findOne({
      where: {
        routeId: route.id,
        ...(route.organizationId ? { organizationId: route.organizationId } : {}),
      } as any,
      order: { versionNumber: 'DESC' },
    });

    if (existingVersion) {
      if (!route.routeData?.route_version && hasVerifiedRoadNetworkRouteEvidence(route.routeData)) {
        route.routeData = {
          ...(route.routeData || {}),
          route_version: this.buildRouteVersionMetadata(existingVersion, existingVersion.status === 'PUBLISHED' ? {
            lastPublishedVersionId: existingVersion.id,
            lastPublishedVersionNumber: existingVersion.versionNumber,
          } : {}),
        };
        await routeRepository.save(route);
      }
      return existingVersion;
    }

    const backfilled = await this.seedPublishedRouteVersion(route, actor, manager, true);
    await this.dispatchEvents.log({
      routeId: route.id,
      organizationId: route.organizationId || null,
      aggregateType: 'ROUTE_VERSION',
      aggregateId: backfilled.id,
      eventType: 'ROUTE_VERSION_BACKFILLED',
      source: 'system',
      code: 'ROUTE_VERSION_BACKFILLED',
      message: `${backfilled.status} route version backfilled for existing route.`,
      actor: this.getActorLabel(actor) || 'system',
      actorUserId: this.getActorUserId(actor),
      payload: {
        routeId: route.id,
        organizationId: route.organizationId || null,
        versionId: backfilled.id,
        versionNumber: backfilled.versionNumber,
      },
    }, manager);
    return backfilled;
  }

  async ensurePlanningDraftVersion(
    route: Route,
    actor?: DispatchActorContext,
    mutationType?: string,
    manager?: EntityManager,
  ): Promise<RouteVersion> {
    assertRouteOperationallyVerified(route.routeData);
    const latestVersion = await this.ensureRouteVersionBackfill(route, actor, manager);
    const routeVersionRepository = manager?.getRepository(RouteVersion) || this.routeVersionRepository;

    if (latestVersion.status !== 'PUBLISHED') {
      route.routeData = {
        ...(route.routeData || {}),
        route_version: this.buildRouteVersionMetadata(latestVersion),
      };
      return latestVersion;
    }

    const draftVersion = routeVersionRepository.create({
      routeId: route.id,
      organizationId: route.organizationId || null,
      versionNumber: await this.getNextRouteVersionNumber(
        route.id,
        route.organizationId,
        manager,
      ),
      status: 'DRAFT',
      snapshot: this.routePresentation.buildRouteVersionSnapshot(route),
      createdByUserId: this.getActorUserId(actor),
    });
    const savedDraft = await routeVersionRepository.save(draftVersion);
    route.routeData = {
      ...(route.routeData || {}),
      route_version: this.buildRouteVersionMetadata(savedDraft, {
        lastPublishedVersionId: latestVersion.id,
        lastPublishedVersionNumber: latestVersion.versionNumber,
        lastPublishedAt: latestVersion.publishedAt?.toISOString() || null,
        forkedFromVersionId: latestVersion.id,
      }),
    };
    await this.dispatchEvents.log({
      routeId: route.id,
      organizationId: route.organizationId || null,
      aggregateType: 'ROUTE_VERSION',
      aggregateId: savedDraft.id,
      eventType: 'ROUTE_DRAFT_FORKED_FROM_PUBLISHED',
      source: 'workflow',
      code: 'ROUTE_DRAFT_FORKED_FROM_PUBLISHED',
      message: `Planning draft forked from published route before ${mutationType || 'mutation'}.`,
      actor: this.getActorLabel(actor),
      actorUserId: this.getActorUserId(actor),
      payload: {
        routeId: route.id,
        mutationType: mutationType || 'unknown',
        draftVersionId: savedDraft.id,
        draftVersionNumber: savedDraft.versionNumber,
        publishedVersionId: latestVersion.id,
        publishedVersionNumber: latestVersion.versionNumber,
      },
    }, manager);
    return savedDraft;
  }

  // Generic edits are proposals, not operational changes. Unlike the legacy
  // planning helper, this method never points the live Route at a DRAFT.
  async getOrCreateEditableDraftVersion(
    route: Route,
    actor?: DispatchActorContext,
    manager?: EntityManager,
  ): Promise<RouteVersion> {
    assertRouteOperationallyVerified(route.routeData);
    const latest = await this.ensureRouteVersionBackfill(route, actor, manager);
    if (latest.status === 'DRAFT') return latest;

    const versions = manager?.getRepository(RouteVersion) || this.routeVersionRepository;
    const draft = versions.create({
      routeId: route.id,
      organizationId: route.organizationId || null,
      versionNumber: latest.versionNumber + 1,
      status: 'DRAFT',
      snapshot: this.routePresentation.buildRouteVersionSnapshot(route),
      createdByUserId: this.getActorUserId(actor),
    });
    const saved = await versions.save(draft);
    await this.dispatchEvents.log({
      routeId: route.id,
      organizationId: route.organizationId || null,
      aggregateType: 'ROUTE_VERSION',
      aggregateId: saved.id,
      eventType: 'ROUTE_DRAFT_FORKED_FROM_PUBLISHED',
      source: 'workflow',
      code: 'ROUTE_DRAFT_FORKED_FROM_PUBLISHED',
      message: 'Editable route draft created without changing the live route.',
      actor: this.getActorLabel(actor),
      actorUserId: this.getActorUserId(actor),
      payload: {
        routeId: route.id,
        draftVersionId: saved.id,
        draftVersionNumber: saved.versionNumber,
        forkedFromVersionId: latest.id,
      },
    }, manager);
    return saved;
  }
}
