import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  Module,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards
} from '@nestjs/common';
import { RecordDriverPingSchema, type TransportLiveRun } from '@convocationos/contracts';
import { estimateEtaMinutes, haversineKm } from '@convocationos/adapters';
import {
  ConvocationAuthGuard,
  DatabaseService,
  RateLimiterService,
  RequirePermission,
  type AuthenticatedRequest
} from '../security/security.module.js';

function parseBody<T>(
  schema: { safeParse: (v: unknown) => { success: boolean; data?: T; error?: { issues: unknown[] } } },
  raw: unknown
): T {
  const res = schema.safeParse(raw);
  if (!res.success || res.data === undefined) {
    throw new BadRequestException({ message: 'Validation failed', issues: res.error?.issues ?? [] });
  }
  return res.data;
}

@Controller('api/v1')
export class FleetController {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(RateLimiterService) private readonly rateLimiter: RateLimiterService
  ) {}

  /**
   * Unauthenticated driver location pusher. A driver opens a tokenised link in
   * the phone browser (no native app); the page POSTs GPS fixes here. The opaque
   * per-schedule token is the only credential — resolution and tenant/event
   * scoping happen entirely inside the SECURITY DEFINER function, so no ambient
   * DB trust is granted. GPS is simulated in tests; the contract is identical for
   * a real device feed.
   */
  @Post('transport/driver-ping')
  async recordDriverPing(@Body() rawBody: unknown, @Req() req: AuthenticatedRequest) {
    const ip = req.ip ?? req.socket?.remoteAddress ?? 'local';
    this.rateLimiter.enforce(`driver-ping:${ip}`, 120, 60_000);

    const input = parseBody(RecordDriverPingSchema, rawBody);
    const result = await this.database.db.withPreAuthQuery(async (client) => {
      const r = await client.query<{
        r: { accepted: boolean; routeTitle?: string; destinationVenue?: string };
      }>('SELECT record_transport_ping($1,$2,$3,$4) AS r', [
        input.driverToken,
        input.latitude,
        input.longitude,
        input.speedKph ?? null
      ]);
      return r.rows[0]!.r;
    });

    if (!result.accepted) {
      // Deliberately opaque: never reveal whether a token is merely unknown.
      throw new NotFoundException('Driver link is not recognised');
    }
    return {
      accepted: true,
      routeTitle: result.routeTitle ?? null,
      destinationVenue: result.destinationVenue ?? null
    };
  }

  /** Command Centre live fleet map: latest position + derived ETA per run. */
  @UseGuards(ConvocationAuthGuard)
  @RequirePermission('command:view')
  @Get('events/:eventId/transport/live-map')
  async getLiveMap(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Req() req: AuthenticatedRequest
  ): Promise<{ eventId: string; generatedAtIso: string; runs: TransportLiveRun[] }> {
    const p = req.principal!;
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const ev = await client.query('SELECT 1 FROM events WHERE id = $1 AND tenant_id = $2', [
        eventId,
        p.tenantId
      ]);
      if (ev.rowCount === 0) throw new NotFoundException('Event not found');

      const res = await client.query<{
        id: string;
        route_title: string;
        vehicle_plate_or_code: string;
        status: string;
        destination_name: string;
        destination_latitude: number | null;
        destination_longitude: number | null;
        last_latitude: number | null;
        last_longitude: number | null;
        last_speed_kph: number | null;
        last_ping_at: string | null;
        ping_age_seconds: number | null;
      }>(
        `SELECT ts.id, ts.route_title, ts.vehicle_plate_or_code, ts.status,
                v.name AS destination_name, v.latitude AS destination_latitude,
                v.longitude AS destination_longitude,
                ts.last_latitude, ts.last_longitude, ts.last_speed_kph,
                to_char(ts.last_ping_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS last_ping_at,
                CASE WHEN ts.last_ping_at IS NULL THEN NULL
                     ELSE EXTRACT(EPOCH FROM (now() - ts.last_ping_at)) END AS ping_age_seconds
         FROM transport_schedules ts
         JOIN venues v ON v.id = ts.destination_venue_id
         WHERE ts.tenant_id = $1 AND ts.event_id = $2
         ORDER BY ts.departure_at ASC`,
        [p.tenantId, eventId]
      );

      const runs: TransportLiveRun[] = res.rows.map((r) => {
        const hasFix =
          r.last_latitude !== null &&
          r.last_longitude !== null &&
          r.destination_latitude !== null &&
          r.destination_longitude !== null;
        const distanceKm = hasFix
          ? haversineKm(
              r.last_latitude as number,
              r.last_longitude as number,
              r.destination_latitude as number,
              r.destination_longitude as number
            )
          : null;
        return {
          scheduleId: r.id,
          routeTitle: r.route_title,
          vehiclePlateOrCode: r.vehicle_plate_or_code,
          status: r.status,
          destinationVenueName: r.destination_name,
          destinationLatitude: r.destination_latitude,
          destinationLongitude: r.destination_longitude,
          lastLatitude: r.last_latitude,
          lastLongitude: r.last_longitude,
          lastSpeedKph: r.last_speed_kph,
          lastPingAtIso: r.last_ping_at,
          pingAgeSeconds: r.ping_age_seconds === null ? null : Math.round(Number(r.ping_age_seconds)),
          distanceKm: distanceKm === null ? null : Math.round(distanceKm * 10) / 10,
          etaMinutes: estimateEtaMinutes(distanceKm, r.last_speed_kph)
        };
      });

      return { eventId, generatedAtIso: new Date().toISOString(), runs };
    });
  }
}

@Module({
  controllers: [FleetController]
})
export class FleetModule {}
