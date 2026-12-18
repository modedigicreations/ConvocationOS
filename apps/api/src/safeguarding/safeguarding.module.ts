import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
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
  EstablishGuardianshipSchema,
  QrBadgeClaimsSchema,
  RecordMinorMovementSchema,
  SAFEGUARDING_SENSITIVE_DEPARTMENTS,
  SetVolunteerSafeguardingSchema,
  type QrBadgeClaims
} from '@convocationos/contracts';
import { verifyQrBadgeToken } from '@convocationos/crypto';
import {
  AuditLedgerService,
  ConvocationAuthGuard,
  DatabaseService,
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

@UseGuards(ConvocationAuthGuard)
@Controller('api/v1')
export class SafeguardingController {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(AuditLedgerService) private readonly audit: AuditLedgerService
  ) {}

  private async assertEventExists(client: pg.PoolClient, tenantId: string, eventId: string): Promise<void> {
    const r = await client.query('SELECT 1 FROM events WHERE id = $1 AND tenant_id = $2', [eventId, tenantId]);
    if (r.rowCount === 0) throw new NotFoundException('Event not found');
  }

  /**
   * Verify a signed badge QR for this event and return its parsed claims, after
   * confirming the badge row exists, is not revoked, and belongs to this tenant/event.
   */
  private async verifyEventBadgeQr(
    client: pg.PoolClient,
    tenantId: string,
    eventId: string,
    qrToken: string
  ): Promise<QrBadgeClaims> {
    const evRes = await client.query<{ badge_public_key_spki: string }>(
      'SELECT badge_public_key_spki FROM events WHERE id = $1 AND tenant_id = $2',
      [eventId, tenantId]
    );
    const ev = evRes.rows[0];
    if (!ev) throw new NotFoundException('Event not found');

    const verified = verifyQrBadgeToken<QrBadgeClaims>(qrToken, ev.badge_public_key_spki);
    if (!verified.valid) {
      throw new ForbiddenException(`QR badge verification failed: ${verified.reason}`);
    }
    const claims = parseBody(QrBadgeClaimsSchema, verified.claims);
    if (claims.tid !== tenantId || claims.eid !== eventId) {
      throw new ForbiddenException('QR badge belongs to a different convention or organisation');
    }
    const badgeRes = await client.query<{ is_revoked: boolean }>(
      'SELECT is_revoked FROM badges WHERE id = $1 AND event_id = $2 AND tenant_id = $3',
      [claims.bid, eventId, tenantId]
    );
    const badge = badgeRes.rows[0];
    if (!badge || badge.is_revoked) {
      throw new ForbiddenException('Badge has been revoked or does not exist');
    }
    return claims;
  }

  // --- Volunteer safeguarding clearance (vetting for sensitive departments) ---

  @RequirePermission('volunteer:manage')
  @Patch('volunteers/:volunteerId/safeguarding')
  async setVolunteerSafeguarding(
    @Param('volunteerId', ParseUUIDPipe) volunteerId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(SetVolunteerSafeguardingSchema, rawBody);
    if (input.safeguardingStatus === 'CLEARED' && !input.clearedUntil) {
      throw new BadRequestException('clearedUntil is required when marking a volunteer CLEARED');
    }
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const upd = await client.query<{ id: string }>(
        `UPDATE standing_volunteers
         SET safeguarding_status = $1,
             safeguarding_reference = $2,
             safeguarding_cleared_until = $3::date,
             safeguarding_updated_by_user_id = $4,
             safeguarding_updated_at = now()
         WHERE id = $5 AND tenant_id = $6
         RETURNING id`,
        [
          input.safeguardingStatus,
          input.safeguardingReference ?? null,
          input.safeguardingStatus === 'CLEARED' ? input.clearedUntil : null,
          p.userId,
          volunteerId,
          p.tenantId
        ]
      );
      if (upd.rowCount === 0) throw new NotFoundException('Volunteer not found');

      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        action: 'VOLUNTEER_SAFEGUARDING_UPDATED',
        targetType: 'standing_volunteer',
        targetId: volunteerId,
        metadata: { status: input.safeguardingStatus, clearedUntil: input.clearedUntil ?? null }
      });

      return {
        volunteerId,
        safeguardingStatus: input.safeguardingStatus,
        clearedUntil: input.safeguardingStatus === 'CLEARED' ? input.clearedUntil : null
      };
    });
  }

  // --- Minor guardianship establishment (guardian proven by signed QR) ---

  @RequirePermission('delegate:manage')
  @Post('events/:eventId/child-safety/guardianships')
  async establishGuardianship(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(EstablishGuardianshipSchema, rawBody);
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertEventExists(client, p.tenantId, eventId);

      const guardianClaims = await this.verifyEventBadgeQr(client, p.tenantId, eventId, input.guardianQrToken);
      const guardianDelegateId = guardianClaims.sub;
      const guardianBadgeId = guardianClaims.bid;

      if (guardianDelegateId === input.minorDelegateId) {
        throw new BadRequestException('A delegate cannot be their own guardian');
      }

      // Both parties must be delegates registered in THIS event/tenant.
      const minorRes = await client.query<{ id: string }>(
        'SELECT id FROM delegates WHERE id = $1 AND event_id = $2 AND tenant_id = $3',
        [input.minorDelegateId, eventId, p.tenantId]
      );
      if (minorRes.rowCount === 0) throw new NotFoundException('Minor delegate not found in this convention');

      const guardianDelRes = await client.query<{ id: string }>(
        'SELECT id FROM delegates WHERE id = $1 AND event_id = $2 AND tenant_id = $3',
        [guardianDelegateId, eventId, p.tenantId]
      );
      if (guardianDelRes.rowCount === 0) {
        throw new BadRequestException('Guardian badge does not belong to a delegate in this convention');
      }

      await client.query('UPDATE delegates SET is_minor = true WHERE id = $1 AND tenant_id = $2', [
        input.minorDelegateId,
        p.tenantId
      ]);

      await client.query(
        `INSERT INTO minor_guardianships (
          tenant_id, event_id, minor_delegate_id, guardian_delegate_id, guardian_badge_id,
          relationship, created_by_user_id
        ) VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (event_id, minor_delegate_id)
        DO UPDATE SET guardian_delegate_id = EXCLUDED.guardian_delegate_id,
                      guardian_badge_id = EXCLUDED.guardian_badge_id,
                      relationship = EXCLUDED.relationship,
                      created_by_user_id = EXCLUDED.created_by_user_id,
                      created_at = now()`,
        [
          p.tenantId,
          eventId,
          input.minorDelegateId,
          guardianDelegateId,
          guardianBadgeId,
          input.relationship,
          p.userId
        ]
      );

      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        action: 'MINOR_GUARDIANSHIP_ESTABLISHED',
        targetType: 'delegate',
        targetId: input.minorDelegateId,
        metadata: { guardianDelegateId, relationship: input.relationship }
      });

      return {
        minorDelegateId: input.minorDelegateId,
        guardianDelegateId,
        relationship: input.relationship
      };
    });
  }

  // --- Guarded minor check-in / check-out (guardian QR must match) ---

  @RequirePermission('attendance:checkin')
  @Post('events/:eventId/child-safety/minor-movement')
  async recordMinorMovement(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(RecordMinorMovementSchema, rawBody);
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertEventExists(client, p.tenantId, eventId);

      const minorClaims = await this.verifyEventBadgeQr(client, p.tenantId, eventId, input.minorQrToken);
      const guardianClaims = await this.verifyEventBadgeQr(client, p.tenantId, eventId, input.guardianQrToken);
      const minorDelegateId = minorClaims.sub;
      const guardianBadgeId = guardianClaims.bid;

      const venueOk = await client.query(
        'SELECT 1 FROM event_venues WHERE tenant_id = $1 AND event_id = $2 AND venue_id = $3',
        [p.tenantId, eventId, input.venueId]
      );
      if (venueOk.rowCount === 0) throw new BadRequestException('Venue is not linked to this convention event');

      const gRes = await client.query<{ guardian_delegate_id: string; guardian_badge_id: string }>(
        `SELECT guardian_delegate_id, guardian_badge_id
         FROM minor_guardianships
         WHERE tenant_id = $1 AND event_id = $2 AND minor_delegate_id = $3`,
        [p.tenantId, eventId, minorDelegateId]
      );
      const guardianship = gRes.rows[0];
      if (!guardianship) {
        throw new ForbiddenException('No guardianship is registered for this minor');
      }
      // The guardian QR presented MUST be the exact badge on file for this minor.
      if (guardianship.guardian_badge_id !== guardianBadgeId) {
        throw new ForbiddenException('Guardian badge does not match the guardian registered for this minor');
      }

      const insRes = await client.query<{ id: string; recorded_at: string }>(
        `INSERT INTO minor_presence_events (
          tenant_id, event_id, minor_delegate_id, guardian_delegate_id, guardian_badge_id,
          venue_id, direction, note, recorded_by_user_id
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        RETURNING id, recorded_at`,
        [
          p.tenantId,
          eventId,
          minorDelegateId,
          guardianship.guardian_delegate_id,
          guardianBadgeId,
          input.venueId,
          input.direction,
          input.note ?? null,
          p.userId
        ]
      );

      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        action: 'MINOR_MOVEMENT_RECORDED',
        targetType: 'delegate',
        targetId: minorDelegateId,
        metadata: { direction: input.direction, venueId: input.venueId }
      });

      return {
        movementId: insRes.rows[0]!.id,
        minorDelegateId,
        direction: input.direction,
        onSite: input.direction === 'IN',
        recordedAt: insRes.rows[0]!.recorded_at
      };
    });
  }

  @RequirePermission('command:view')
  @Get('events/:eventId/child-safety/overview')
  async getChildSafetyOverview(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertEventExists(client, p.tenantId, eventId);

      const minorsRes = await client.query<{ total_minors: string; with_guardian: string }>(
        `SELECT
           COUNT(*) FILTER (WHERE d.is_minor)::text AS total_minors,
           COUNT(*) FILTER (WHERE d.is_minor AND g.minor_delegate_id IS NOT NULL)::text AS with_guardian
         FROM delegates d
         LEFT JOIN minor_guardianships g
           ON g.minor_delegate_id = d.id AND g.event_id = d.event_id AND g.tenant_id = d.tenant_id
         WHERE d.tenant_id = $1 AND d.event_id = $2`,
        [p.tenantId, eventId]
      );

      // On-site minors: latest movement per minor is IN.
      const onSiteRes = await client.query<{ on_site: string }>(
        `WITH latest AS (
           SELECT DISTINCT ON (minor_delegate_id) minor_delegate_id, direction
           FROM minor_presence_events
           WHERE tenant_id = $1 AND event_id = $2
           ORDER BY minor_delegate_id, recorded_at DESC
         )
         SELECT COUNT(*) FILTER (WHERE direction = 'IN')::text AS on_site FROM latest`,
        [p.tenantId, eventId]
      );

      // Safeguarding clearance of volunteers deployed to sensitive departments.
      const clearanceRes = await client.query<{
        department_code: string;
        safeguarding_status: string;
        cleared_until: string | null;
        cnt: string;
      }>(
        `SELECT d.department_code, sv.safeguarding_status,
                sv.safeguarding_cleared_until::text AS cleared_until,
                COUNT(*)::text AS cnt
         FROM volunteer_deployments d
         JOIN standing_volunteers sv ON sv.id = d.volunteer_id
         WHERE d.tenant_id = $1 AND d.event_id = $2
           AND d.department_code = ANY($3::text[])
         GROUP BY d.department_code, sv.safeguarding_status, sv.safeguarding_cleared_until`,
        [p.tenantId, eventId, [...SAFEGUARDING_SENSITIVE_DEPARTMENTS]]
      );

      const nowIso = new Date().toISOString().slice(0, 10);
      let sensitiveDeployed = 0;
      let clearedCurrent = 0;
      const byDepartment: Record<string, { total: number; cleared: number; expiredOrMissing: number }> = {};
      for (const row of clearanceRes.rows) {
        const cnt = Number(row.cnt);
        sensitiveDeployed += cnt;
        const dep = (byDepartment[row.department_code] ??= { total: 0, cleared: 0, expiredOrMissing: 0 });
        dep.total += cnt;
        const isCurrentlyCleared =
          row.safeguarding_status === 'CLEARED' &&
          row.cleared_until !== null &&
          row.cleared_until >= nowIso;
        if (isCurrentlyCleared) {
          dep.cleared += cnt;
          clearedCurrent += cnt;
        } else {
          dep.expiredOrMissing += cnt;
        }
      }

      return {
        eventId,
        minors: {
          totalRegistered: Number(minorsRes.rows[0]?.total_minors ?? 0),
          withGuardianship: Number(minorsRes.rows[0]?.with_guardian ?? 0),
          currentlyOnSite: Number(onSiteRes.rows[0]?.on_site ?? 0)
        },
        sensitiveDepartmentStaffing: {
          sensitiveDepartments: [...SAFEGUARDING_SENSITIVE_DEPARTMENTS],
          deployedVolunteers: sensitiveDeployed,
          currentlyCleared: clearedCurrent,
          uncleared: sensitiveDeployed - clearedCurrent,
          byDepartment
        }
      };
    });
  }
}

@Module({
  controllers: [SafeguardingController]
})
export class SafeguardingModule {}
