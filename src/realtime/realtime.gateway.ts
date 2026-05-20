import { Logger } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { AuthService } from 'src/auth/auth.service';
import { PrismaService } from 'src/prisma/prisma.service';

// Operator dashboard origin(s) for socket handshake CORS. Mirrors the
// CORS_ALLOWED_ORIGINS pattern used by buildCorsOriginChecker for HTTP.
// In prod, set the env var explicitly. In dev, missing var falls back
// to permissive — JWT handshake auth is the real gate.
const socketCorsOrigin = (() => {
  const explicit = (process.env.CORS_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return explicit.length > 0 ? explicit : true;
})();

@WebSocketGateway({
  cors: { origin: socketCorsOrigin, credentials: true },
})
export class RealtimeGateway implements OnGatewayConnection, OnGatewayDisconnect {
  private readonly logger = new Logger(RealtimeGateway.name);

  @WebSocketServer() server!: Server;

  constructor(
    private readonly authService: AuthService,
    private readonly prisma: PrismaService,
  ) {}

  async handleConnection(client: Socket): Promise<void> {
    const token =
      typeof client.handshake.auth?.token === 'string'
        ? (client.handshake.auth.token as string)
        : undefined;

    if (!token) {
      this.logger.warn(`Socket ${client.id} connected without token; disconnecting`);
      client.disconnect(true);
      return;
    }

    try {
      const auth = await this.authService.authenticate(token);
      client.data.organizationId = auth.organization.id;
      client.data.operatorId = auth.user.id;
      await client.join(`org:${auth.organization.id}`);
      this.logger.log(
        `Socket ${client.id} joined org:${auth.organization.id} (operator ${auth.user.id})`,
      );
    } catch (err) {
      this.logger.warn(`Socket ${client.id} auth failed: ${(err as Error).message}`);
      client.disconnect(true);
    }
  }

  handleDisconnect(client: Socket): void {
    const orgId = client.data.organizationId as string | undefined;
    if (orgId) {
      this.logger.log(`Socket ${client.id} disconnected (org:${orgId})`);
    }
  }

  /**
   * Operator acknowledged a new order. Conditional update wins the race when
   * two operators tap simultaneously; the broadcast fires either way so the
   * loser's modal also closes.
   */
  @SubscribeMessage('ack:order')
  async ackOrder(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { orderId?: string } | undefined,
  ): Promise<void> {
    const orderId = data?.orderId;
    const organizationId = client.data.organizationId as string | undefined;
    const operatorId = client.data.operatorId as string | undefined;
    if (typeof orderId !== 'string' || !organizationId || !operatorId) return;

    // Verify org owns this order. Orders don't move orgs, so two-step
    // (ownership-check + conditional-update) is safe without a transaction.
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, restaurant: { organizationId } },
      select: { id: true },
    });
    if (!order) return;

    const { count } = await this.prisma.order.updateMany({
      where: { id: orderId, acknowledgedAt: null },
      data: { acknowledgedAt: new Date(), acknowledgedBy: operatorId },
    });

    this.server.to(`org:${organizationId}`).emit('order:acked', {
      orderId,
      byOperatorId: count > 0 ? operatorId : null,
    });
  }

  /**
   * Operator acknowledged a new reservation. Reservation has organizationId
   * directly, so ownership + conditional update collapse into one query.
   */
  @SubscribeMessage('ack:reservation')
  async ackReservation(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { reservationId?: string } | undefined,
  ): Promise<void> {
    const reservationId = data?.reservationId;
    const organizationId = client.data.organizationId as string | undefined;
    const operatorId = client.data.operatorId as string | undefined;
    if (typeof reservationId !== 'string' || !organizationId || !operatorId) return;

    const { count } = await this.prisma.reservation.updateMany({
      where: { id: reservationId, organizationId, acknowledgedAt: null },
      data: { acknowledgedAt: new Date(), acknowledgedBy: operatorId },
    });

    this.server.to(`org:${organizationId}`).emit('reservation:acked', {
      reservationId,
      byOperatorId: count > 0 ? operatorId : null,
    });
  }
}
