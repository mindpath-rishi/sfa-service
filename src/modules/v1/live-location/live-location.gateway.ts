import { Logger, OnModuleInit } from '@nestjs/common';
import { registerSocketCounter } from 'src/core/metrics/app-metrics';
import { JwtService } from '@nestjs/jwt';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Public } from 'src/core/decorators/public.decorator';
import { isBackOfficeUser } from 'src/core/guards/back-office-only.guard';
import { JwtPayload } from 'src/shared/interfaces/jwt-payload.interface';
import { TrackLiveLocationDto } from './dto/track-live-location.dto';
import { LiveLocationService } from './live-location.service';

const MANAGER_ROOM = 'live-location-managers';

@WebSocketGateway({
  cors: { origin: true, credentials: true },
  transports: ['websocket'],
})
@Public()
export class LiveLocationGateway implements OnGatewayConnection, OnModuleInit {
  private readonly logger = new Logger(LiveLocationGateway.name);

  @WebSocketServer()
  private readonly server!: Server;

  constructor(
    private readonly jwtService: JwtService,
    private readonly liveLocationService: LiveLocationService,
  ) {}

  onModuleInit() {
    registerSocketCounter(
      'liveLocation',
      () => this.server?.sockets.sockets.size ?? 0,
    );
    this.liveLocationService.setRealtimeListener((update) =>
      this.server?.to(MANAGER_ROOM).emit('live-location:update', update),
    );
  }

  async handleConnection(client: Socket) {
    try {
      const authorization = client.handshake.headers.authorization;
      const token =
        client.handshake.auth?.token ||
        (authorization?.startsWith('Bearer ')
          ? authorization.slice(7)
          : undefined);
      if (!token) throw new Error('Missing access token');

      const payload = await this.jwtService.verifyAsync<JwtPayload>(token);
      if (!payload.sub) throw new Error('Invalid access token');
      client.data.auth = payload;
    } catch {
      client.disconnect(true);
    }
  }

  @SubscribeMessage('live-location:subscribe')
  subscribe(@ConnectedSocket() client: Socket) {
    const auth = client.data.auth as JwtPayload | undefined;
    if (!auth?.sub) return { success: false, statusCode: 401 };
    // Same audience as GET /employee/manager/live-locations (@BackOfficeOnly):
    // field users must never receive other users' positions.
    if (!isBackOfficeUser(auth.role, auth.roleId)) {
      return { success: false, statusCode: 403 };
    }
    void client.join(MANAGER_ROOM);
    return { success: true, statusCode: 200 };
  }

  @SubscribeMessage('live-location:track')
  async track(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: TrackLiveLocationDto,
  ) {
    const auth = client.data.auth as JwtPayload | undefined;
    if (!auth?.sub) return { success: false, statusCode: 401 };

    try {
      // Real-time delivery must not wait for MongoDB. Only points that pass the
      // live filter (accuracy, order, no GPS spikes) move the marker; storage
      // keeps only points that add information (see LocationPointsStore).
      const data = this.liveLocationService.createRealtimeUpdate(
        payload,
        auth.sub,
        auth.vanId,
      );
      // Nothing is shown or stored once the day has ended; the phone stops
      if (await this.liveLocationService.hasDayEnded(data).catch(() => false)) {
        return {
          success: true,
          statusCode: 200,
          dayEnded: true,
          message: 'Day ended',
        };
      }
      if (this.liveLocationService.shouldBroadcast(data)) {
        this.server.to(MANAGER_ROOM).emit('live-location:update', data);
      }
      void this.liveLocationService.recordDeviceContact(
        auth.sub,
        payload,
        data.location.capturedAt,
      );
      void this.liveLocationService.markAlive(auth.sub, [
        data.location.capturedAt,
      ]);
      // Stationary ping: online status + live marker only, never a route point
      if (payload.ping) {
        return { success: true, statusCode: 200, message: 'Ping received' };
      }
      void this.liveLocationService.storePoint(data).catch((error) => {
        this.logger.error(
          `Failed to persist sampled location (van ${data.vanId})`,
          error instanceof Error ? error.stack : String(error),
        );
      });
      return {
        success: true,
        statusCode: 200,
        message: 'Location broadcast',
        data,
      };
    } catch (error) {
      const statusCode =
        typeof (error as { getStatus?: () => number })?.getStatus === 'function'
          ? (error as { getStatus: () => number }).getStatus()
          : 500;
      return {
        success: false,
        statusCode,
        message:
          error instanceof Error ? error.message : 'Location upload failed',
      };
    }
  }
}
