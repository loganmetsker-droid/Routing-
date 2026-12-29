import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayInit,
  OnGatewayConnection,
  OnGatewayDisconnect,
  ConnectedSocket,
  MessageBody,
} from '@nestjs/websockets';
import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { Server, Socket } from 'socket.io';
import { Interval } from '@nestjs/schedule';
import { Repository } from 'typeorm';
import { SocketAuthority } from '../../common/websocket/socket-authority';
import { canReadFleet, FLEET_READ_ROLES } from '../../common/guards/fleet-read.roles';
import { AuthSession } from '../auth/entities/auth-session.entity';
import { TrackingService, VehicleLocation } from './tracking.service';
import { createCorsOriginValidator } from '../../common/http/cors-origin.util';
import {
  authenticateSocket,
  socketOrganizationRoom,
} from '../../common/websocket/socket-auth.util';
import { TelemetryAdmissionUnavailableError, TelemetryRateLimitError } from './telemetry-admission.service';

/**
 * WebSocket Gateway for real-time vehicle tracking
 */
@WebSocketGateway({
  cors: {
    origin: createCorsOriginValidator(),
    credentials: true,
  },
  namespace: '/tracking',
})
export class TrackingGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(TrackingGateway.name);
  private connectedClients = new Map<string, string>();
  private readonly locationBursts = new Map<string, { start: number; count: number }>();
  private readonly authority: SocketAuthority;

  constructor(
    private readonly trackingService: TrackingService,
    private readonly jwtService: JwtService,
    @InjectRepository(AuthSession)
    private readonly authSessions: Repository<AuthSession>,
  ) { this.authority = new SocketAuthority(authSessions); }

  onModuleDestroy() { this.authority.close(); this.locationBursts.clear(); }

  private admitLocationMessage(clientId: string) {
    const now = Date.now();
    const current = this.locationBursts.get(clientId);
    if (!current || now - current.start >= 1000) {
      this.locationBursts.set(clientId, { start: now, count: 1 });
      return true;
    }
    if (current.count >= 4) return false;
    current.count += 1;
    return true;
  }

  private emitToOrganization(
    organizationId: string,
    event: string,
    payload: Record<string, unknown>,
    channel?: string,
  ) {
    const room = socketOrganizationRoom('tracking', organizationId, channel);
    void this.authority.emit(room, event, { ...payload, organizationId }, FLEET_READ_ROLES);
  }

  private organizationIdsWithClients() {
    return Array.from(new Set(this.connectedClients.values()));
  }

  /**
   * Gateway initialization
   */
  afterInit(server: Server) {
    this.logger.log('🚀 Tracking WebSocket Gateway initialized');
  }

  /**
   * Handle client connection
   */
  async handleConnection(client: Socket) {
    let organizationId: string;
    try {
      if (!await this.authority.authenticateAndAttach(client, () => authenticateSocket(
        this.jwtService,
        client,
        this.authSessions,
      ))) return;
      const currentAuth = await this.authority.authorize(client);
      if (!currentAuth) return;
      organizationId = currentAuth.organizationId;
      if (!canReadFleet(currentAuth.roles)) return;
      client.join(socketOrganizationRoom('tracking', organizationId));
      this.connectedClients.set(client.id, organizationId);
      this.logger.log(`Client connected: ${client.id} org=${organizationId}`);
    } catch (error) {
      this.logger.warn(`Rejected tracking socket ${client.id}`);
      client.emit('error', { message: 'Unauthorized socket connection' });
      client.disconnect(true);
      return;
    }

    try {
      // Send current vehicle locations immediately on connect
      const locations = await this.trackingService.getLatestVehicleLocations({
        organizationId,
      });

      const currentAuth = await this.authority.authorize(client);
      if (!currentAuth || !canReadFleet(currentAuth.roles)) return;
      client.emit('vehicle:locations', {
        vehicles: locations,
        timestamp: new Date().toISOString(),
        count: locations.length,
        organizationId,
      });

      this.logger.log(
        `Sent ${locations.length} vehicle locations to client ${client.id}`,
      );
    } catch (error) {
      this.logger.error(`Failed to send initial tracking locations to client ${client.id}`);
    }
  }

  /**
   * Handle client disconnection
   */
  handleDisconnect(client: Socket) {
    this.authority.remove(client);
    this.locationBursts.delete(client.id);
    this.logger.log(`Client disconnected: ${client.id}`);
    this.connectedClients.delete(client.id);
  }

  /**
   * Subscribe to vehicle location updates
   */
  @SubscribeMessage('subscribe:locations')
  async handleSubscribeLocations(@ConnectedSocket() client: Socket) {
    const auth = await this.authority.authorize(client);
    if (!auth) {
      return { event: 'error', data: { message: 'Unauthorized' } };
    }
    if (!canReadFleet(auth.roles)) {
      return { event: 'error', data: { message: 'Fleet tracking access required' } };
    }
    this.logger.log(
      `Client ${client.id} subscribed to location updates org=${auth.organizationId}`,
    );
    client.join(
      socketOrganizationRoom('tracking', auth.organizationId, 'locations'),
    );
    return {
      event: 'subscribed',
      data: {
        room: 'locations',
        updateInterval: 30000, // 30 seconds
      },
    };
  }

  /**
   * Get location history for specific vehicle
   */
  @SubscribeMessage('get:vehicle-history')
  async handleGetVehicleHistory(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { vehicleId: string; hours?: number },
  ) {
    const auth = await this.authority.authorize(client);
    if (!auth) {
      return { event: 'error', data: { message: 'Unauthorized' } };
    }
    if (!canReadFleet(auth.roles)) {
      return { event: 'error', data: { message: 'Fleet tracking access required' } };
    }
    this.logger.log(
      `Client ${client.id} requested history for vehicle ${data.vehicleId} org=${auth.organizationId}`,
    );

    try {
      const history = await this.trackingService.getVehicleLocationHistory(
        data.vehicleId,
        data.hours || 24,
        auth.organizationId,
      );

      const currentAuth = await this.authority.authorize(client);
      if (!currentAuth || !canReadFleet(currentAuth.roles)) return;
      return {
        event: 'vehicle:history',
        data: {
          vehicleId: data.vehicleId,
          history,
          count: history.length,
        },
      };
    } catch (error) {
      this.logger.error('Failed to fetch tracking vehicle history');
      return {
        event: 'error',
        data: {
          message: 'Failed to fetch vehicle history',
        },
      };
    }
  }

  /**
   * Broadcast vehicle locations to all connected clients every 30 seconds
   */
  @Interval(30000) // 30 seconds
  async broadcastVehicleLocations() {
    if (this.connectedClients.size === 0) {
      this.logger.debug('No connected clients, skipping location broadcast');
      return;
    }

    try {
      this.logger.debug(
        `Broadcasting vehicle locations to ${this.connectedClients.size} clients`,
      );

      for (const organizationId of this.organizationIdsWithClients()) {
        const locations = await this.trackingService.getLatestVehicleLocations({
          organizationId,
        });
        const payload = {
          vehicles: locations,
          timestamp: new Date().toISOString(),
          count: locations.length,
        };
        this.emitToOrganization(
          organizationId,
          'vehicle:locations',
          payload,
          'locations',
        );
        this.emitToOrganization(organizationId, 'vehicle:locations', payload);
      }

      this.logger.debug(
        `Broadcast vehicle locations for ${this.organizationIdsWithClients().length} organizations`,
      );
    } catch (error) {
      this.logger.error('Failed to broadcast tracking vehicle locations');
    }
  }

  /**
   * Manually trigger location broadcast (for testing)
   */
  async triggerLocationBroadcast() {
    this.logger.log('🔧 Manual location broadcast triggered');
    await this.broadcastVehicleLocations();
  }

  /**
   * Emit single vehicle location update
   */
  emitVehicleLocationUpdate(vehicleLocation: VehicleLocation) {
    const organizationId =
      typeof (vehicleLocation as any).organizationId === 'string'
        ? (vehicleLocation as any).organizationId
        : null;
    if (!organizationId) {
      this.logger.warn(
        `Skipping vehicle location broadcast for ${vehicleLocation.vehicleId}: missing organization scope`,
      );
      return;
    }
    this.emitToOrganization(
      organizationId,
      'vehicle:location-update',
      vehicleLocation as any,
    );
  }

  /**
   * Get tracking statistics
   */
  @SubscribeMessage('get:statistics')
  async handleGetStatistics(@ConnectedSocket() client: Socket) {
    const auth = await this.authority.authorize(client);
    if (!auth) {
      return { event: 'error', data: { message: 'Unauthorized' } };
    }
    if (!canReadFleet(auth.roles)) {
      return { event: 'error', data: { message: 'Fleet tracking access required' } };
    }
    try {
      const stats = await this.trackingService.getStatistics(auth.organizationId);
      const currentAuth = await this.authority.authorize(client);
      if (!currentAuth || !canReadFleet(currentAuth.roles)) return;
      return {
        event: 'tracking:statistics',
        data: { ...stats, organizationId: auth.organizationId },
      };
    } catch (error) {
      this.logger.error('Failed to fetch tracking statistics');
      return {
        event: 'error',
        data: { message: 'Failed to fetch statistics' },
      };
    }
  }

  /**
   * Broadcast route update to all connected clients
   * Called when routes are created, updated, or dispatched
   */
  broadcastRouteUpdate(route: any, eventType: 'created' | 'updated' | 'dispatched' | 'completed') {
    const organizationId =
      typeof route?.organizationId === 'string' ? route.organizationId : null;
    if (!organizationId) {
      this.logger.warn(
        `Skipping route ${eventType} broadcast for ${route?.id || 'unknown'}: missing organization scope`,
      );
      return;
    }
    this.logger.log(`Broadcasting route ${eventType}: ${route.id}`);
    this.emitToOrganization(organizationId, 'route:update', {
      type: eventType,
      route,
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Handle driver GPS location updates from mobile app
   */
  @SubscribeMessage('driver:location')
  async handleDriverLocation(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: {
      vehicleId: string;
      lat: number;
      lng: number;
      speed?: number;
      heading?: number;
      timestamp: string;
      routeRunId?: string;
      accuracyMeters?: number;
    },
  ) {
    // This cheap per-socket guard runs before the database-backed authority
    // check. The shared per-driver gate in TrackingService covers reconnects
    // and requests spread across backend replicas.
    if (!this.admitLocationMessage(client.id)) {
      return {
        event: 'error',
        data: { code: 'RATE_LIMITED', message: 'Location update rate limit exceeded' },
      };
    }
    const auth = await this.authority.authorize(client);
    if (!auth) {
      return { event: 'error', data: { message: 'Unauthorized' } };
    }
    try {
      this.logger.debug(
        `Received location update for vehicle ${data.vehicleId} from client ${client.id} org=${auth.organizationId}`,
      );

      // Validate data
      if (
        !data.vehicleId ||
        typeof data.lat !== 'number' ||
        Number.isNaN(data.lat) ||
        typeof data.lng !== 'number' ||
        Number.isNaN(data.lng)
      ) {
        return {
          event: 'error',
          data: { message: 'Missing required fields: vehicleId, lat, lng' },
        };
      }

      const persisted = await this.trackingService.ingestTelemetry({
        vehicleId: data.vehicleId,
        lat: data.lat,
        lng: data.lng,
        speed: data.speed,
        heading: data.heading,
        timestamp: data.timestamp,
        metadata: { routeRunId: data.routeRunId, accuracyMeters: data.accuracyMeters },
        organizationId: auth.organizationId,
      }, auth);

      if (persisted.persisted !== false && persisted.currentPositionUpdated !== false) {
        this.emitToOrganization(auth.organizationId, 'vehicle:location-update', {
          vehicleId: persisted.vehicleId,
          lat: data.lat,
          lng: data.lng,
          speed: data.speed,
          heading: data.heading,
          ...(persisted.accuracyMeters === undefined ? {} : { accuracyMeters: persisted.accuracyMeters }),
          timestamp: persisted.timestamp,
        });
      }

      this.logger.debug(persisted.currentPositionUpdated === false
        ? `Stored late location history for vehicle ${persisted.vehicleId}; current position left unchanged`
        : `Location updated for vehicle ${persisted.vehicleId} and broadcast to clients`);

      return {
        event: 'location:acknowledged',
        data: {
          vehicleId: persisted.vehicleId,
          timestamp: persisted.timestamp,
          currentPositionUpdated: persisted.currentPositionUpdated !== false,
          ...(persisted.persisted === false ? { duplicate: true } : {}),
        },
      };
    } catch (error) {
      if (error instanceof TelemetryRateLimitError || error instanceof TelemetryAdmissionUnavailableError) {
        return { event: 'error', data: error.getResponse() };
      }
      this.logger.error('Failed to handle driver location');
      return {
        event: 'error',
        data: { message: 'Failed to update location' },
      };
    }
  }
}
