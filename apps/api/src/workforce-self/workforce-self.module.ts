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
  Patch,
  Post,
  Req,
  UseGuards
} from '@nestjs/common';
import type pg from 'pg';
import {
  AwardRecognitionPointsSchema,
  ResolveShiftSwapRequestSchema,
  VolunteerSelfAvailabilitySchema,
  VolunteerSelfDashboardSchema,
  VolunteerSelfShiftSwapSchema
} from '@convocationos/contracts';
import {
  AuditLedgerService,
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

// ============================================================================
// Public (token-authorised) volunteer self-service — no session, no guard.
// ============================================================================
@Controller('api/v1/workforce/self')
export class WorkforceSelfPublicController {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(RateLimiterService) private readonly rateLimiter: RateLimiterService
  ) {}

  private throttle(req: AuthenticatedRequest, bucket: string): void {
    const ip = req.ip ?? req.socket?.remoteAddress ?? 'local';
    this.rateLimiter.enforce(`${bucket}:${ip}`, 60, 60_000);
  }

  @Post('dashboard')
  async dashboard(@Body() rawBody: unknown, @Req() req: AuthenticatedRequest) {
    this.throttle(req, 'wf-self-dash');
    const input = parseBody(VolunteerSelfDashboardSchema, rawBody);
    const data = await this.database.db.withPreAuthQuery(async (client) => {
      const r = await client.query<{ d: unknown }>('SELECT volunteer_self_dashboard($1) AS d', [input.token]);
      return r.rows[0]?.d ?? null;
    });
    if (data === null) throw new NotFoundException('Self-service link is not recognised');
    return data;
  }

  @Post('availability')
  async recordAvailability(@Body() rawBody: unknown, @Req() req: AuthenticatedRequest) {
    this.throttle(req, 'wf-self-avail');
    const input = parseBody(VolunteerSelfAvailabilitySchema, rawBody);
    const result = await this.database.db.withPreAuthQuery(async (client) => {
      const r = await client.query<{
        r: { recorded: boolean; reason?: string; availabilityId?: string };
      }>('SELECT volunteer_self_record_availability($1,$2,$3,$4,$5) AS r', [
        input.token,
        input.eventId,
        input.unavailableFromIso,
        input.unavailableToIso,
        input.note ?? null
      ]);
      return r.rows[0]!.r;
    });
    if (!result.recorded) {
      if (result.reason === 'BAD_WINDOW') {
        throw new BadRequestException('The unavailable window must end after it begins');
      }
      if (result.reason === 'NOT_DEPLOYED') {
        throw new BadRequestException('You are not deployed to this convention');
      }
      throw new NotFoundException('Self-service link is not recognised');
    }
    return { recorded: true, availabilityId: result.availabilityId };
  }

  @Post('shift-swap')
  async requestShiftSwap(@Body() rawBody: unknown, @Req() req: AuthenticatedRequest) {
    this.throttle(req, 'wf-self-swap');
    const input = parseBody(VolunteerSelfShiftSwapSchema, rawBody);
    const result = await this.database.db.withPreAuthQuery(async (client) => {
      const r = await client.query<{
        r: { created: boolean; reason?: string; requestId?: string };
      }>('SELECT volunteer_self_request_swap($1,$2,$3) AS r', [
        input.token,
        input.shiftId,
        input.reason ?? null
      ]);
      return r.rows[0]!.r;
    });
    if (!result.created) {
      if (result.reason === 'ALREADY_OPEN') {
        throw new BadRequestException('You already have an open swap request for this shift');
      }
      if (result.reason === 'NOT_ASSIGNED') {
        throw new BadRequestException('You are not assigned to this shift');
      }
      throw new NotFoundException('Self-service link is not recognised');
    }
    return { created: true, requestId: result.requestId };
  }
}

// ============================================================================
// Staff-side workforce management (authenticated).
// ============================================================================
@UseGuards(ConvocationAuthGuard)
@Controller('api/v1')
export class WorkforceSelfStaffController {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(AuditLedgerService) private readonly audit: AuditLedgerService
  ) {}

  private async assertEventExists(client: pg.PoolClient, tenantId: string, eventId: string): Promise<void> {
    const r = await client.query('SELECT 1 FROM events WHERE id = $1 AND tenant_id = $2', [eventId, tenantId]);
    if (r.rowCount === 0) throw new NotFoundException('Event not found');
  }

  @RequirePermission('volunteer:manage')
  @Post('events/:eventId/volunteers/:volunteerId/recognition')
  async awardRecognition(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Param('volunteerId', ParseUUIDPipe) volunteerId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(AwardRecognitionPointsSchema, rawBody);
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertEventExists(client, p.tenantId, eventId);
      const upd = await client.query<{ id: string; recognition_points: number }>(
        `UPDATE volunteer_deployments
         SET recognition_points = recognition_points + $1
         WHERE tenant_id = $2 AND event_id = $3 AND volunteer_id = $4
         RETURNING id, recognition_points`,
        [input.points, p.tenantId, eventId, volunteerId]
      );
      const dep = upd.rows[0];
      if (!dep) throw new NotFoundException('Volunteer is not deployed to this convention');
      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        action: 'VOLUNTEER_RECOGNITION_AWARDED',
        targetType: 'volunteer_deployment',
        targetId: dep.id,
        metadata: { points: input.points, reason: input.reason ?? null }
      });
      return { deploymentId: dep.id, recognitionPoints: dep.recognition_points, awarded: input.points };
    });
  }

  @RequirePermission('volunteer:manage')
  @Get('events/:eventId/shift-swaps')
  async listShiftSwaps(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertEventExists(client, p.tenantId, eventId);
      const res = await client.query<{
        id: string;
        shift_id: string;
        shift_title: string;
        shift_date: string;
        status: string;
        reason: string | null;
        resolution_note: string | null;
        volunteer_name: string;
        created_at: string;
        resolved_at: string | null;
      }>(
        `SELECT ssr.id, ssr.shift_id, s.shift_title, s.shift_date::text AS shift_date,
                ssr.status, ssr.reason, ssr.resolution_note, sv.full_name AS volunteer_name,
                to_char(ssr.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
                to_char(ssr.resolved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS resolved_at
         FROM shift_swap_requests ssr
         JOIN duty_shifts s ON s.id = ssr.shift_id
         JOIN volunteer_deployments d ON d.id = ssr.requesting_deployment_id
         JOIN standing_volunteers sv ON sv.id = d.volunteer_id
         WHERE ssr.tenant_id = $1 AND ssr.event_id = $2
         ORDER BY ssr.created_at DESC`,
        [p.tenantId, eventId]
      );
      return res.rows.map((r) => ({
        id: r.id,
        shiftId: r.shift_id,
        shiftTitle: r.shift_title,
        shiftDate: r.shift_date,
        status: r.status,
        reason: r.reason,
        resolutionNote: r.resolution_note,
        volunteerName: r.volunteer_name,
        createdAt: r.created_at,
        resolvedAt: r.resolved_at
      }));
    });
  }

  @RequirePermission('volunteer:manage')
  @Patch('events/:eventId/shift-swaps/:requestId')
  async resolveShiftSwap(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Param('requestId', ParseUUIDPipe) requestId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(ResolveShiftSwapRequestSchema, rawBody);
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertEventExists(client, p.tenantId, eventId);
      const upd = await client.query<{ id: string }>(
        `UPDATE shift_swap_requests
         SET status = $1, resolution_note = $2, resolved_by_user_id = $3, resolved_at = now()
         WHERE id = $4 AND event_id = $5 AND tenant_id = $6 AND status = 'OPEN'
         RETURNING id`,
        [input.resolution, input.resolutionNote ?? null, p.userId, requestId, eventId, p.tenantId]
      );
      if (upd.rowCount === 0) {
        throw new NotFoundException('Open shift-swap request not found');
      }
      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        action: 'SHIFT_SWAP_RESOLVED',
        targetType: 'shift_swap_request',
        targetId: requestId,
        metadata: { resolution: input.resolution }
      });
      return { requestId, status: input.resolution };
    });
  }
}

@Module({
  controllers: [WorkforceSelfPublicController, WorkforceSelfStaffController]
})
export class WorkforceSelfModule {}
