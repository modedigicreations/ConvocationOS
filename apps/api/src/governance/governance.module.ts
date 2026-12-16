import {
  BadRequestException,
  Body,
  ConflictException,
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
  Put,
  Req,
  UseGuards
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import {
  AllocateResourceToDepartmentSchema,
  ApproveExpenditureSchema,
  CreateBudgetLineSchema,
  CreateConfidentialWelfareRequestSchema,
  CreateEmergencyBroadcastSchema,
  CreateExpenditureRecordSchema,
  CreateFacilityIssueSchema,
  CreateIncidentReportSchema,
  CreateLostAndFoundSchema,
  CreateMedicalResponseSchema,
  CreateWelfareInventoryItemSchema,
  DEPARTMENT_LABELS,
  DEPARTMENT_STATUS_LABELS,
  EscalateIncidentSchema,
  classifyCrowdDensityBand,
  CROWD_DENSITY_BANDS,
  type CrowdDensityBand,
  type VenueCategory,
  QrBadgeClaimsSchema,
  RecordWelfareDistributionSchema,
  ResolveLostAndFoundSchema,
  UpdateDepartmentStatusSchema,
  UpdateMedicalDispatchStatusSchema,
  type DepartmentCode,
  type DepartmentStatus,
  type QrBadgeClaims
} from '@convocationos/contracts';
import { verifyAuditChain, verifyQrBadgeToken } from '@convocationos/crypto';
import { MeteredCommunicationDispatcher } from '@convocationos/adapters';
import {
  AuditLedgerService,
  ConvocationAuthGuard,
  CryptoService,
  DatabaseService,
  RequirePermission,
  RuntimeConfigService,
  type AuthenticatedRequest
} from '../security/security.module.js';

function parseBody<T>(
  schema: { safeParse: (v: unknown) => { success: boolean; data?: T; error?: { issues: unknown[] } } },
  raw: unknown
): T {
  const res = schema.safeParse(raw);
  if (!res.success || res.data === undefined) {
    throw new BadRequestException({
      message: 'Validation failed',
      issues: res.error?.issues ?? []
    });
  }
  return res.data;
}

@UseGuards(ConvocationAuthGuard)
@Controller('api/v1')
export class GovernanceController {
  private readonly commsDispatcher = new MeteredCommunicationDispatcher();

  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(CryptoService) private readonly crypto: CryptoService,
    @Inject(AuditLedgerService) private readonly audit: AuditLedgerService,
    @Inject(RuntimeConfigService) private readonly config: RuntimeConfigService
  ) {}

  private async assertEventExists(
    client: pg.PoolClient,
    tenantId: string,
    eventId: string
  ): Promise<void> {
    const ev = await client.query('SELECT 1 FROM events WHERE id = $1 AND tenant_id = $2', [
      eventId,
      tenantId
    ]);
    if (ev.rowCount === 0) {
      throw new NotFoundException('Event not found');
    }
  }

  private async assertVenueLinkedToEvent(
    client: pg.PoolClient,
    tenantId: string,
    eventId: string,
    venueId: string
  ): Promise<void> {
    await this.assertEventExists(client, tenantId, eventId);
    const v = await client.query(
      'SELECT 1 FROM event_venues WHERE tenant_id = $1 AND event_id = $2 AND venue_id = $3',
      [tenantId, eventId, venueId]
    );
    if (v.rowCount === 0) {
      throw new BadRequestException('Venue is not linked to this convention event');
    }
  }

  // ==========================================================================
  // Pillar 4: Event Command Centre
  // ==========================================================================

  @RequirePermission('command:view')
  @Get('events/:eventId/command-centre')
  async getCommandCentreSnapshot(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertEventExists(client, p.tenantId, eventId);
      const deptRes = await client.query<{
        department_code: DepartmentCode;
        status: DepartmentStatus;
        headline: string;
        active_headcount: number;
        open_blockers_count: number;
        updated_at: string;
      }>(
        `SELECT department_code, status, headline, active_headcount, open_blockers_count, updated_at
         FROM department_status_reports
         WHERE tenant_id = $1 AND event_id = $2
         ORDER BY department_code ASC`,
        [p.tenantId, eventId]
      );

      const incidentsRes = await client.query<{
        id: string;
        category: string;
        severity: string;
        status: string;
        title: string;
        operational_summary: string;
        venue_name: string;
        created_at: string;
      }>(
        `SELECT i.id, i.category, i.severity, i.status, i.title, i.operational_summary,
                v.name AS venue_name, i.created_at
         FROM incidents i
         JOIN venues v ON v.id = i.venue_id
         WHERE i.tenant_id = $1 AND i.event_id = $2
         ORDER BY i.created_at DESC
         LIMIT 25`,
        [p.tenantId, eventId]
      );

      // Sanitized medical dispatch tickets ONLY (no patient names or clinical notes!)
      const medDispatchRes = await client.query<{
        id: string;
        severity: string;
        dispatch_zone_summary: string;
        status: string;
        venue_name: string;
        created_at: string;
      }>(
        `SELECT m.id, m.severity, m.dispatch_zone_summary, m.status, v.name AS venue_name, m.created_at
         FROM medical_dispatch_tickets m
         JOIN venues v ON v.id = m.venue_id
         WHERE m.tenant_id = $1 AND m.event_id = $2
         ORDER BY m.created_at DESC
         LIMIT 20`,
        [p.tenantId, eventId]
      );

      const lostRes = await client.query<{
        id: string;
        item_type: string;
        item_description: string;
        reporter_contact: string;
        status: string;
        venue_name: string;
        created_at: string;
      }>(
        `SELECT l.id, l.item_type, l.item_description, l.reporter_contact, l.status,
                v.name AS venue_name, l.created_at
         FROM lost_and_found_items l
         JOIN venues v ON v.id = l.venue_id
         WHERE l.tenant_id = $1 AND l.event_id = $2
         ORDER BY l.created_at DESC
         LIMIT 20`,
        [p.tenantId, eventId]
      );

      const facRes = await client.query<{
        id: string;
        issue_type: string;
        severity: string;
        status: string;
        description: string;
        venue_name: string;
        created_at: string;
      }>(
        `SELECT f.id, f.issue_type, f.severity, f.status, f.description, v.name AS venue_name, f.created_at
         FROM facility_issues f
         JOIN venues v ON v.id = f.venue_id
         WHERE f.tenant_id = $1 AND f.event_id = $2
         ORDER BY f.created_at DESC
         LIMIT 20`,
        [p.tenantId, eventId]
      );

      const commsRes = await client.query<{
        id: string;
        channel: string;
        audience_scope: string;
        recipient_count: number;
        sms_credits_used: number;
        whatsapp_credits_used: number;
        provider_receipt_id: string;
        message_body: string;
        created_at: string;
      }>(
        `SELECT id, channel, audience_scope, recipient_count, sms_credits_used,
                whatsapp_credits_used, provider_receipt_id, message_body, created_at
         FROM emergency_broadcast_logs
         WHERE tenant_id = $1 AND event_id = $2
         ORDER BY created_at DESC
         LIMIT 15`,
        [p.tenantId, eventId]
      );

      const rollupRes = await client.query<{ rollup: Record<string, unknown> }>(
        'SELECT get_executive_confidential_rollups($1) AS rollup',
        [eventId]
      );

      return {
        departmentStatuses: deptRes.rows.map((d) => ({
          departmentCode: d.department_code,
          departmentLabel: DEPARTMENT_LABELS[d.department_code] ?? d.department_code,
          status: d.status,
          statusLabel: DEPARTMENT_STATUS_LABELS[d.status] ?? d.status,
          headline: d.headline,
          activeHeadcount: d.active_headcount,
          openBlockersCount: d.open_blockers_count,
          updatedAt: d.updated_at
        })),
        incidents: incidentsRes.rows.map((i) => ({
          id: i.id,
          category: i.category,
          severity: i.severity,
          status: i.status,
          title: i.title,
          operationalSummary: i.operational_summary,
          venueName: i.venue_name,
          createdAt: i.created_at
        })),
        medicalDispatchBoard: medDispatchRes.rows.map((m) => ({
          ticketId: m.id,
          severity: m.severity,
          dispatchZoneSummary: m.dispatch_zone_summary,
          status: m.status,
          venueName: m.venue_name,
          createdAt: m.created_at
        })),
        lostAndFound: lostRes.rows.map((l) => ({
          id: l.id,
          itemType: l.item_type,
          itemDescription: l.item_description,
          reporterContact: l.reporter_contact,
          status: l.status,
          venueName: l.venue_name,
          createdAt: l.created_at
        })),
        facilityIssues: facRes.rows.map((f) => ({
          id: f.id,
          issueType: f.issue_type,
          severity: f.severity,
          status: f.status,
          description: f.description,
          venueName: f.venue_name,
          createdAt: f.created_at
        })),
        emergencyBroadcastLogs: commsRes.rows.map((c) => ({
          id: c.id,
          channel: c.channel,
          audienceScope: c.audience_scope,
          recipientCount: c.recipient_count,
          smsCreditsUsed: c.sms_credits_used,
          whatsappCreditsUsed: c.whatsapp_credits_used,
          providerReceiptId: c.provider_receipt_id,
          messageBody: c.message_body,
          createdAt: c.created_at
        })),
        privacySafeConfidentialRollups: rollupRes.rows[0]?.rollup ?? {}
      };
    });
  }

  /**
   * Live crowd-density & capacity safety board.
   * Aggregates attendance check-ins into currently-active sessions per venue and
   * compares against each venue's rated capacity, producing a density band so the
   * Command Centre can act on crowd-crush risk before it becomes critical.
   */
  @RequirePermission('command:view')
  @Get('events/:eventId/command-centre/occupancy')
  async getCrowdSafetyBoard(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertEventExists(client, p.tenantId, eventId);

      const rows = await client.query<{
        venue_id: string;
        venue_name: string;
        venue_code: string;
        category: VenueCategory;
        capacity: number;
        active_session_count: string;
        live_occupancy: string;
        cumulative_checkins: string;
      }>(
        `WITH linked_venues AS (
           SELECT v.id, v.name, v.code, v.category, v.capacity
           FROM event_venues ev
           JOIN venues v ON v.id = ev.venue_id
           WHERE ev.tenant_id = $1 AND ev.event_id = $2
         ),
         active_sessions AS (
           SELECT s.id AS session_id, s.venue_id
           FROM event_sessions s
           WHERE s.tenant_id = $1 AND s.event_id = $2
             AND now() >= s.starts_at AND now() < s.ends_at
         ),
         live AS (
           SELECT a.venue_id, COUNT(DISTINCT a.badge_id) AS live_occupancy
           FROM attendance_checkins a
           JOIN active_sessions s ON s.session_id = a.session_id
           WHERE a.tenant_id = $1 AND a.event_id = $2
           GROUP BY a.venue_id
         ),
         cumulative AS (
           SELECT a.venue_id, COUNT(*) AS cumulative_checkins
           FROM attendance_checkins a
           WHERE a.tenant_id = $1 AND a.event_id = $2
           GROUP BY a.venue_id
         ),
         session_counts AS (
           SELECT venue_id, COUNT(*) AS active_session_count
           FROM active_sessions
           GROUP BY venue_id
         )
         SELECT lv.id AS venue_id, lv.name AS venue_name, lv.code AS venue_code,
                lv.category, lv.capacity,
                COALESCE(sc.active_session_count, 0)::text AS active_session_count,
                COALESCE(live.live_occupancy, 0)::text AS live_occupancy,
                COALESCE(cumulative.cumulative_checkins, 0)::text AS cumulative_checkins
         FROM linked_venues lv
         LEFT JOIN session_counts sc ON sc.venue_id = lv.id
         LEFT JOIN live ON live.venue_id = lv.id
         LEFT JOIN cumulative ON cumulative.venue_id = lv.id
         ORDER BY lv.name ASC`,
        [p.tenantId, eventId]
      );

      const venues = rows.rows.map((r) => {
        const capacity = Number(r.capacity);
        const liveOccupancy = Number(r.live_occupancy);
        const utilizationPercent =
          capacity > 0 ? Math.round((liveOccupancy / capacity) * 100) : 0;
        return {
          venueId: r.venue_id,
          venueName: r.venue_name,
          venueCode: r.venue_code,
          category: r.category,
          capacity,
          activeSessionCount: Number(r.active_session_count),
          liveOccupancy,
          cumulativeCheckins: Number(r.cumulative_checkins),
          utilizationPercent,
          densityBand: classifyCrowdDensityBand(utilizationPercent)
        };
      });

      // Sort most-at-risk first for the Command Centre board.
      const bandRank = (b: CrowdDensityBand) => CROWD_DENSITY_BANDS.indexOf(b);
      venues.sort(
        (a, b) =>
          bandRank(b.densityBand) - bandRank(a.densityBand) ||
          b.utilizationPercent - a.utilizationPercent ||
          a.venueName.localeCompare(b.venueName)
      );

      const totalCapacity = venues.reduce((s, v) => s + v.capacity, 0);
      const totalLiveOccupancy = venues.reduce((s, v) => s + v.liveOccupancy, 0);
      const highestBand: CrowdDensityBand = venues.reduce<CrowdDensityBand>(
        (acc, v) => (bandRank(v.densityBand) > bandRank(acc) ? v.densityBand : acc),
        'NORMAL'
      );

      return {
        eventId,
        generatedAtIso: new Date().toISOString(),
        totalCapacity,
        totalLiveOccupancy,
        overallUtilizationPercent:
          totalCapacity > 0 ? Math.round((totalLiveOccupancy / totalCapacity) * 100) : 0,
        highestBand,
        venuesInCriticalCount: venues.filter((v) => v.densityBand === 'CRITICAL').length,
        venuesInHighOrCriticalCount: venues.filter(
          (v) => v.densityBand === 'HIGH' || v.densityBand === 'CRITICAL'
        ).length,
        venues
      };
    });
  }

  @RequirePermission('command:operate')
  @Put('events/:eventId/command-centre/department-status')
  async updateDepartmentStatus(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(UpdateDepartmentStatusSchema, rawBody);

    const isOrgCommandLeader =
      p.orgRole === 'ORG_OWNER' ||
      p.orgRole === 'ORG_ADMIN' ||
      p.orgRole === 'OPERATIONS_DIRECTOR';
    if (!isOrgCommandLeader && !p.departments.includes(input.departmentCode)) {
      throw new ForbiddenException(
        `Department staff can only update status for their assigned department (${input.departmentCode})`
      );
    }

    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertEventExists(client, p.tenantId, eventId);
      await client.query(
        `INSERT INTO department_status_reports (
          tenant_id, event_id, department_code, status, headline,
          active_headcount, open_blockers_count, updated_by_user_id, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
        ON CONFLICT (event_id, department_code) DO UPDATE
        SET status = EXCLUDED.status,
            headline = EXCLUDED.headline,
            active_headcount = EXCLUDED.active_headcount,
            open_blockers_count = EXCLUDED.open_blockers_count,
            updated_by_user_id = EXCLUDED.updated_by_user_id,
            updated_at = now()`,
        [
          p.tenantId,
          eventId,
          input.departmentCode,
          input.status,
          input.headline,
          input.activeHeadcount,
          input.openBlockersCount,
          p.userId
        ]
      );

      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        departmentCode: input.departmentCode,
        action: 'DEPARTMENT_STATUS_REPORT_UPDATED',
        targetType: 'department_status',
        targetId: `${eventId}:${input.departmentCode}`,
        metadata: { status: input.status, headline: input.headline }
      });

      return {
        departmentCode: input.departmentCode,
        departmentLabel: DEPARTMENT_LABELS[input.departmentCode],
        status: input.status,
        statusLabel: DEPARTMENT_STATUS_LABELS[input.status],
        headline: input.headline
      };
    });
  }

  @RequirePermission('command:operate')
  @Post('events/:eventId/incidents')
  async createIncident(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(CreateIncidentReportSchema, rawBody);
    const incidentId = randomUUID();

    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertVenueLinkedToEvent(client, p.tenantId, eventId, input.venueId);
      await client.query(
        `INSERT INTO incidents (
          id, tenant_id, event_id, venue_id, category, severity, status,
          title, operational_summary, reported_by_user_id
        ) VALUES ($1, $2, $3, $4, $5, $6, 'OPEN', $7, $8, $9)`,
        [
          incidentId,
          p.tenantId,
          eventId,
          input.venueId,
          input.category,
          input.severity,
          input.title,
          input.operationalSummary,
          p.userId
        ]
      );

      if (input.confidentialSecurityNotes) {
        if (!p.departments.includes('SECURITY')) {
          throw new ForbiddenException(
            'Confidential Security witness notes can only be recorded by SECURITY department staff'
          );
        }
        const orgRes = await client.query<{ wrapped_dek: string }>(
          'SELECT wrapped_dek FROM organisations WHERE id = $1',
          [p.tenantId]
        );
        const dek = this.crypto.unwrapDek(orgRes.rows[0]!.wrapped_dek, p.tenantId);
        const cipher = this.crypto.encryptField(input.confidentialSecurityNotes, dek, {
          tenantId: p.tenantId,
          departmentCode: 'SECURITY',
          table: 'security_confidential_notes',
          column: 'witness_notes_ciphertext'
        });
        await client.query(
          `INSERT INTO security_confidential_notes (
            tenant_id, event_id, incident_id, witness_notes_ciphertext, recorded_by_user_id
          ) VALUES ($1, $2, $3, $4, $5)`,
          [p.tenantId, eventId, incidentId, cipher, p.userId]
        );
      }

      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        departmentCode: 'SECURITY',
        action: 'INCIDENT_REPORTED',
        targetType: 'incident',
        targetId: incidentId,
        metadata: { category: input.category, severity: input.severity }
      });

      return { id: incidentId, status: 'OPEN', ...input, confidentialSecurityNotes: undefined };
    });
  }

  @RequirePermission('command:operate')
  @Patch('events/:eventId/incidents/:incidentId')
  async escalateIncident(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Param('incidentId', ParseUUIDPipe) incidentId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(EscalateIncidentSchema, rawBody);
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const upd = await client.query(
        `UPDATE incidents
         SET status = $1,
             severity = COALESCE($2, severity),
             resolution_summary = COALESCE($3, resolution_summary),
             updated_at = now()
         WHERE id = $4 AND event_id = $5 AND tenant_id = $6`,
        [
          input.status,
          input.severity ?? null,
          input.resolutionSummary ?? null,
          incidentId,
          eventId,
          p.tenantId
        ]
      );
      if (upd.rowCount === 0) {
        throw new NotFoundException('Incident not found');
      }
      return { incidentId, status: input.status };
    });
  }

  // Confidential Medical Response (MEDICAL department strictly isolated via FORCE RLS + AES-256-GCM)
  @RequirePermission('medical:confidential')
  @Post('events/:eventId/medical/cases')
  async createMedicalCase(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(CreateMedicalResponseSchema, rawBody);
    const ticketId = randomUUID();
    const caseId = randomUUID();

    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertVenueLinkedToEvent(client, p.tenantId, eventId, input.venueId);
      const orgRes = await client.query<{ wrapped_dek: string }>(
        'SELECT wrapped_dek FROM organisations WHERE id = $1',
        [p.tenantId]
      );
      const dek = this.crypto.unwrapDek(orgRes.rows[0]!.wrapped_dek, p.tenantId);

      // 1. Sanitized non-PII dispatch ticket visible on Command Centre board
      await client.query(
        `INSERT INTO medical_dispatch_tickets (
          id, tenant_id, event_id, venue_id, severity, dispatch_zone_summary, status, created_by_user_id
        ) VALUES ($1, $2, $3, $4, $5, $6, 'DISPATCHED', $7)`,
        [
          ticketId,
          p.tenantId,
          eventId,
          input.venueId,
          input.severity,
          input.dispatchZoneSummary,
          p.userId
        ]
      );

      // 2. Confidential clinical triage record protected by MEDICAL-only RLS + MEDICAL-AAD AES-256-GCM
      const nameCipher = this.crypto.encryptField(input.patientFullName, dek, {
        tenantId: p.tenantId,
        departmentCode: 'MEDICAL',
        table: 'medical_confidential_cases',
        column: 'patient_name_ciphertext'
      });
      const triageCipher = this.crypto.encryptField(input.clinicalTriageNotes, dek, {
        tenantId: p.tenantId,
        departmentCode: 'MEDICAL',
        table: 'medical_confidential_cases',
        column: 'clinical_triage_ciphertext'
      });
      const treatmentCipher = input.treatmentProvided
        ? this.crypto.encryptField(input.treatmentProvided, dek, {
            tenantId: p.tenantId,
            departmentCode: 'MEDICAL',
            table: 'medical_confidential_cases',
            column: 'treatment_ciphertext'
          })
        : null;

      await client.query(
        `INSERT INTO medical_confidential_cases (
          id, ticket_id, tenant_id, event_id, patient_name_ciphertext, patient_age_group,
          clinical_triage_ciphertext, treatment_ciphertext, recorded_by_user_id
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          caseId,
          ticketId,
          p.tenantId,
          eventId,
          nameCipher,
          input.patientAgeGroup,
          triageCipher,
          treatmentCipher,
          p.userId
        ]
      );

      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        departmentCode: 'MEDICAL',
        action: 'MEDICAL_RESPONSE_CASE_RECORDED',
        targetType: 'medical_dispatch_ticket',
        targetId: ticketId,
        metadata: { severity: input.severity, ageGroup: input.patientAgeGroup }
      });

      return {
        caseId,
        ticketId,
        severity: input.severity,
        dispatchZoneSummary: input.dispatchZoneSummary,
        status: 'DISPATCHED'
      };
    });
  }

  @RequirePermission('medical:confidential')
  @Get('events/:eventId/medical/cases')
  async listConfidentialMedicalCases(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertEventExists(client, p.tenantId, eventId);
      const orgRes = await client.query<{ wrapped_dek: string }>(
        'SELECT wrapped_dek FROM organisations WHERE id = $1',
        [p.tenantId]
      );
      const dek = this.crypto.unwrapDek(orgRes.rows[0]!.wrapped_dek, p.tenantId);

      const res = await client.query<{
        id: string;
        ticket_id: string;
        severity: string;
        dispatch_zone_summary: string;
        status: string;
        venue_name: string;
        patient_name_ciphertext: string;
        patient_age_group: string;
        clinical_triage_ciphertext: string;
        treatment_ciphertext: string | null;
        created_at: string;
      }>(
        `SELECT mc.id, mc.ticket_id, mt.severity, mt.dispatch_zone_summary, mt.status,
                v.name AS venue_name, mc.patient_name_ciphertext, mc.patient_age_group,
                mc.clinical_triage_ciphertext, mc.treatment_ciphertext, mc.created_at
         FROM medical_confidential_cases mc
         JOIN medical_dispatch_tickets mt ON mt.id = mc.ticket_id
         JOIN venues v ON v.id = mt.venue_id
         WHERE mc.tenant_id = $1 AND mc.event_id = $2
         ORDER BY mc.created_at DESC`,
        [p.tenantId, eventId]
      );

      return res.rows.map((r) => ({
        caseId: r.id,
        ticketId: r.ticket_id,
        severity: r.severity,
        status: r.status,
        venueName: r.venue_name,
        dispatchZoneSummary: r.dispatch_zone_summary,
        patientFullName: this.crypto.decryptField(r.patient_name_ciphertext, dek, {
          tenantId: p.tenantId,
          departmentCode: 'MEDICAL',
          table: 'medical_confidential_cases',
          column: 'patient_name_ciphertext'
        }),
        patientAgeGroup: r.patient_age_group,
        clinicalTriageNotes: this.crypto.decryptField(r.clinical_triage_ciphertext, dek, {
          tenantId: p.tenantId,
          departmentCode: 'MEDICAL',
          table: 'medical_confidential_cases',
          column: 'clinical_triage_ciphertext'
        }),
        treatmentProvided: r.treatment_ciphertext
          ? this.crypto.decryptField(r.treatment_ciphertext, dek, {
              tenantId: p.tenantId,
              departmentCode: 'MEDICAL',
              table: 'medical_confidential_cases',
              column: 'treatment_ciphertext'
            })
          : null,
        createdAt: r.created_at
      }));
    });
  }

  @RequirePermission('medical:confidential')
  @Patch('events/:eventId/medical/tickets/:ticketId/status')
  async updateMedicalTicketStatus(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Param('ticketId', ParseUUIDPipe) ticketId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(UpdateMedicalDispatchStatusSchema, rawBody);
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const upd = await client.query(
        `UPDATE medical_dispatch_tickets
         SET status = $1, updated_at = now()
         WHERE id = $2 AND event_id = $3 AND tenant_id = $4`,
        [input.status, ticketId, eventId, p.tenantId]
      );
      if (upd.rowCount === 0) {
        throw new NotFoundException('Medical dispatch ticket not found');
      }
      if (input.treatmentProvided) {
        const orgRes = await client.query<{ wrapped_dek: string }>(
          'SELECT wrapped_dek FROM organisations WHERE id = $1',
          [p.tenantId]
        );
        const dek = this.crypto.unwrapDek(orgRes.rows[0]!.wrapped_dek, p.tenantId);
        const treatmentCipher = this.crypto.encryptField(input.treatmentProvided, dek, {
          tenantId: p.tenantId,
          departmentCode: 'MEDICAL',
          table: 'medical_confidential_cases',
          column: 'treatment_ciphertext'
        });
        await client.query(
          `UPDATE medical_confidential_cases
           SET treatment_ciphertext = $1, updated_at = now()
           WHERE ticket_id = $2 AND tenant_id = $3`,
          [treatmentCipher, ticketId, p.tenantId]
        );
      }
      return { ticketId, status: input.status };
    });
  }

  @RequirePermission('command:operate')
  @Post('events/:eventId/lost-and-found')
  async createLostAndFound(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(CreateLostAndFoundSchema, rawBody);
    const id = randomUUID();
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertVenueLinkedToEvent(client, p.tenantId, eventId, input.venueId);
      await client.query(
        `INSERT INTO lost_and_found_items (
          id, tenant_id, event_id, venue_id, item_type, item_description, reporter_contact
        ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          id,
          p.tenantId,
          eventId,
          input.venueId,
          input.itemType,
          input.itemDescription,
          input.reporterContact
        ]
      );
      return { id, status: 'OPEN', ...input };
    });
  }

  @RequirePermission('command:operate')
  @Patch('events/:eventId/lost-and-found/:itemId')
  async resolveLostAndFound(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(ResolveLostAndFoundSchema, rawBody);
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const upd = await client.query(
        `UPDATE lost_and_found_items
         SET status = $1, claimant_summary = $2
         WHERE id = $3 AND event_id = $4 AND tenant_id = $5`,
        [input.status, input.claimantSummary ?? null, itemId, eventId, p.tenantId]
      );
      if (upd.rowCount === 0) {
        throw new NotFoundException('Lost-and-found item not found');
      }
      return { id: itemId, status: input.status };
    });
  }

  @RequirePermission('command:operate')
  @Post('events/:eventId/facility-issues')
  async createFacilityIssue(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(CreateFacilityIssueSchema, rawBody);
    const id = randomUUID();
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertVenueLinkedToEvent(client, p.tenantId, eventId, input.venueId);
      await client.query(
        `INSERT INTO facility_issues (
          id, tenant_id, event_id, venue_id, issue_type, severity, description
        ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          id,
          p.tenantId,
          eventId,
          input.venueId,
          input.issueType,
          input.severity,
          input.description
        ]
      );
      return { id, status: 'OPEN', ...input };
    });
  }

  @RequirePermission('command:broadcast')
  @Post('events/:eventId/emergency-broadcasts')
  async sendEmergencyBroadcast(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(CreateEmergencyBroadcastSchema, rawBody);
    const logId = randomUUID();

    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertEventExists(client, p.tenantId, eventId);
      const orgRes = await client.query<{
        sms_credits_balance: number;
        whatsapp_credits_balance: number;
      }>(
        `SELECT sms_credits_balance, whatsapp_credits_balance
         FROM organisations WHERE id = $1 FOR UPDATE`,
        [p.tenantId]
      );
      const org = orgRes.rows[0]!;
      const outcome = this.commsDispatcher.evaluateAndDispatch({
        channel: input.channel,
        recipientCount: input.recipientCount,
        availableSmsCredits: org.sms_credits_balance,
        availableWhatsappCredits: org.whatsapp_credits_balance,
        messageBody: input.messageBody
      });

      if (!outcome.allowed) {
        throw new BadRequestException(outcome.rejectionReason ?? 'Insufficient communication credits');
      }

      if (outcome.smsCreditsConsumed > 0 || outcome.whatsappCreditsConsumed > 0) {
        await client.query(
          `UPDATE organisations
           SET sms_credits_balance = sms_credits_balance - $1,
               whatsapp_credits_balance = whatsapp_credits_balance - $2
           WHERE id = $3`,
          [outcome.smsCreditsConsumed, outcome.whatsappCreditsConsumed, p.tenantId]
        );
      }

      await client.query(
        `INSERT INTO emergency_broadcast_logs (
          id, tenant_id, event_id, channel, audience_scope, recipient_count,
          sms_credits_used, whatsapp_credits_used, provider_receipt_id, message_body, sent_by_user_id
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          logId,
          p.tenantId,
          eventId,
          input.channel,
          input.audienceScope,
          input.recipientCount,
          outcome.smsCreditsConsumed,
          outcome.whatsappCreditsConsumed,
          outcome.providerReceiptId,
          input.messageBody,
          p.userId
        ]
      );

      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        departmentCode: 'EXECUTIVE',
        action: 'EMERGENCY_BROADCAST_DISPATCHED',
        targetType: 'emergency_broadcast',
        targetId: logId,
        metadata: {
          channel: input.channel,
          recipientCount: input.recipientCount,
          smsCreditsConsumed: outcome.smsCreditsConsumed,
          whatsappCreditsConsumed: outcome.whatsappCreditsConsumed
        }
      });

      return {
        id: logId,
        providerReceiptId: outcome.providerReceiptId,
        smsCreditsConsumed: outcome.smsCreditsConsumed,
        whatsappCreditsConsumed: outcome.whatsappCreditsConsumed
      };
    });
  }

  // ==========================================================================
  // Pillar 5: Welfare & Resource Distribution
  // ==========================================================================

  @RequirePermission('welfare:operate')
  @Post('events/:eventId/welfare/inventory')
  async createWelfareInventoryItem(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(CreateWelfareInventoryItemSchema, rawBody);
    const itemId = randomUUID();
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertEventExists(client, p.tenantId, eventId);
      await client.query(
        `INSERT INTO welfare_inventory_items (
          id, tenant_id, event_id, sku_code, item_name, category, unit_label, initial_quantity, remaining_quantity
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)`,
        [
          itemId,
          p.tenantId,
          eventId,
          input.skuCode,
          input.itemName,
          input.category,
          input.unitLabel,
          input.initialQuantity
        ]
      );
      return { id: itemId, remainingQuantity: input.initialQuantity, ...input };
    });
  }

  @Get('events/:eventId/welfare/inventory')
  async listWelfareInventory(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertEventExists(client, p.tenantId, eventId);
      const res = await client.query<{
        id: string;
        sku_code: string;
        item_name: string;
        category: string;
        unit_label: string;
        initial_quantity: number;
        remaining_quantity: number;
      }>(
        `SELECT id, sku_code, item_name, category, unit_label, initial_quantity, remaining_quantity
         FROM welfare_inventory_items WHERE tenant_id = $1 AND event_id = $2
         ORDER BY category ASC, item_name ASC`,
        [p.tenantId, eventId]
      );
      return res.rows.map((w) => ({
        id: w.id,
        skuCode: w.sku_code,
        itemName: w.item_name,
        category: w.category,
        unitLabel: w.unit_label,
        initialQuantity: w.initial_quantity,
        remainingQuantity: w.remaining_quantity,
        distributedQuantity: w.initial_quantity - w.remaining_quantity
      }));
    });
  }

  @RequirePermission('welfare:operate')
  @Post('events/:eventId/welfare/allocations')
  async allocateToDepartment(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(AllocateResourceToDepartmentSchema, rawBody);
    const allocId = randomUUID();
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const stockRes = await client.query(
        `UPDATE welfare_inventory_items
         SET remaining_quantity = remaining_quantity - $1
         WHERE id = $2 AND event_id = $3 AND tenant_id = $4 AND remaining_quantity >= $1`,
        [input.quantity, input.inventoryItemId, eventId, p.tenantId]
      );
      if (stockRes.rowCount === 0) {
        throw new ConflictException('Insufficient inventory stock for department allocation');
      }
      await client.query(
        `INSERT INTO welfare_department_allocations (
          id, tenant_id, event_id, inventory_item_id, target_department_code,
          quantity, purpose_note, allocated_by_user_id
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          allocId,
          p.tenantId,
          eventId,
          input.inventoryItemId,
          input.targetDepartmentCode,
          input.quantity,
          input.purposeNote,
          p.userId
        ]
      );
      return { id: allocId, ...input };
    });
  }

  @RequirePermission('welfare:operate')
  @Post('events/:eventId/welfare/distribute')
  async recordQrDistribution(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(RecordWelfareDistributionSchema, rawBody);
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const evRes = await client.query<{ badge_public_key_spki: string }>(
        'SELECT badge_public_key_spki FROM events WHERE id = $1 AND tenant_id = $2',
        [eventId, p.tenantId]
      );
      const ev = evRes.rows[0];
      if (!ev) {
        throw new NotFoundException('Event not found');
      }
      await this.assertVenueLinkedToEvent(client, p.tenantId, eventId, input.venueId);

      const verified = verifyQrBadgeToken<QrBadgeClaims>(input.qrToken, ev.badge_public_key_spki);
      if (!verified.valid) {
        throw new ForbiddenException(`Invalid beneficiary QR badge: ${verified.reason}`);
      }
      const claims = parseBody(QrBadgeClaimsSchema, verified.claims);
      if (claims.tid !== p.tenantId || claims.eid !== eventId) {
        throw new ForbiddenException('Badge does not belong to this convention');
      }

      const bRes = await client.query<{
        id: string;
        is_revoked: boolean;
        subject_type: string;
        subject_id: string;
      }>(
        'SELECT id, is_revoked, subject_type, subject_id FROM badges WHERE id = $1 AND event_id = $2 AND tenant_id = $3',
        [claims.bid, eventId, p.tenantId]
      );
      const badge = bRes.rows[0];
      if (!badge || badge.is_revoked) {
        throw new ForbiddenException('Beneficiary badge is revoked or invalid');
      }
      if (badge.subject_type === 'DELEGATE') {
        const delRes = await client.query<{ accreditation_status: string }>(
          'SELECT accreditation_status FROM delegates WHERE id = $1 AND event_id = $2 AND tenant_id = $3',
          [badge.subject_id, eventId, p.tenantId]
        );
        if (delRes.rows[0]?.accreditation_status !== 'APPROVED') {
          throw new ForbiddenException(
            'Beneficiary accreditation is pending Protocol approval or revoked'
          );
        }
      } else if (badge.subject_type === 'VOLUNTEER') {
        const volRes = await client.query<{ verification_status: string }>(
          'SELECT verification_status FROM standing_volunteers WHERE id = $1 AND tenant_id = $2',
          [badge.subject_id, p.tenantId]
        );
        if (volRes.rows[0]?.verification_status !== 'VERIFIED') {
          throw new ForbiddenException('Volunteer verification is suspended or inactive');
        }
      }

      const dupCheck = await client.query(
        `SELECT 1 FROM welfare_distributions
         WHERE tenant_id = $1 AND inventory_item_id = $2 AND badge_id = $3 AND distribution_window = $4`,
        [p.tenantId, input.inventoryItemId, badge.id, input.distributionWindow]
      );
      if ((dupCheck.rowCount ?? 0) > 0) {
        throw new ConflictException(
          `Beneficiary has already collected for distribution window ${input.distributionWindow}`
        );
      }

      const stockRes = await client.query<{ remaining_quantity: number }>(
        `UPDATE welfare_inventory_items
         SET remaining_quantity = remaining_quantity - $1
         WHERE id = $2 AND event_id = $3 AND tenant_id = $4 AND remaining_quantity >= $1
         RETURNING remaining_quantity`,
        [input.quantity, input.inventoryItemId, eventId, p.tenantId]
      );
      if (stockRes.rowCount === 0) {
        throw new ConflictException('Insufficient inventory stock remaining');
      }

      const distId = randomUUID();
      const distIns = await client.query(
        `INSERT INTO welfare_distributions (
          id, tenant_id, event_id, inventory_item_id, badge_id, subject_id,
          distribution_window, quantity, venue_id, source_mode, distributed_by_user_id
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'ONLINE', $10)
        ON CONFLICT (inventory_item_id, badge_id, distribution_window) DO NOTHING`,
        [
          distId,
          p.tenantId,
          eventId,
          input.inventoryItemId,
          badge.id,
          claims.sub,
          input.distributionWindow,
          input.quantity,
          input.venueId,
          p.userId
        ]
      );
      if (distIns.rowCount === 0) {
        // A concurrent request redeemed this window after our dup-check and stock
        // decrement; restore the units and report a clean conflict (not a 500).
        await client.query(
          `UPDATE welfare_inventory_items
           SET remaining_quantity = remaining_quantity + $1
           WHERE id = $2 AND event_id = $3 AND tenant_id = $4`,
          [input.quantity, input.inventoryItemId, eventId, p.tenantId]
        );
        throw new ConflictException(
          `Beneficiary has already collected for distribution window ${input.distributionWindow}`
        );
      }

      return {
        distributionId: distId,
        beneficiaryName: claims.name,
        distributionWindow: input.distributionWindow,
        quantity: input.quantity,
        remainingQuantity: stockRes.rows[0]!.remaining_quantity
      };
    });
  }

  // Confidential Welfare Hardship Requests (WELFARE department strictly isolated via FORCE RLS + AES-256-GCM)
  @RequirePermission('welfare:confidential')
  @Post('events/:eventId/welfare/confidential-requests')
  async createConfidentialWelfareRequest(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(CreateConfidentialWelfareRequestSchema, rawBody);
    const reqId = randomUUID();

    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertEventExists(client, p.tenantId, eventId);
      const orgRes = await client.query<{ wrapped_dek: string }>(
        'SELECT wrapped_dek FROM organisations WHERE id = $1',
        [p.tenantId]
      );
      const dek = this.crypto.unwrapDek(orgRes.rows[0]!.wrapped_dek, p.tenantId);

      const nameCipher = this.crypto.encryptField(input.beneficiaryName, dek, {
        tenantId: p.tenantId,
        departmentCode: 'WELFARE',
        table: 'welfare_confidential_requests',
        column: 'beneficiary_name_ciphertext'
      });
      const phoneCipher = this.crypto.encryptField(input.beneficiaryPhone, dek, {
        tenantId: p.tenantId,
        departmentCode: 'WELFARE',
        table: 'welfare_confidential_requests',
        column: 'beneficiary_phone_ciphertext'
      });
      const notesCipher = this.crypto.encryptField(input.confidentialCaseNotes, dek, {
        tenantId: p.tenantId,
        departmentCode: 'WELFARE',
        table: 'welfare_confidential_requests',
        column: 'case_notes_ciphertext'
      });

      await client.query(
        `INSERT INTO welfare_confidential_requests (
          id, tenant_id, event_id, request_category, beneficiary_name_ciphertext,
          beneficiary_phone_ciphertext, case_notes_ciphertext, approved_relief_amount_minor,
          recorded_by_user_id
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          reqId,
          p.tenantId,
          eventId,
          input.requestCategory,
          nameCipher,
          phoneCipher,
          notesCipher,
          input.approvedReliefAmountMinor,
          p.userId
        ]
      );

      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        departmentCode: 'WELFARE',
        action: 'CONFIDENTIAL_WELFARE_REQUEST_LOGGED',
        targetType: 'welfare_confidential_request',
        targetId: reqId,
        metadata: {
          category: input.requestCategory,
          approvedReliefAmountMinor: input.approvedReliefAmountMinor
        }
      });

      return {
        id: reqId,
        requestCategory: input.requestCategory,
        approvedReliefAmountMinor: input.approvedReliefAmountMinor,
        status: 'APPROVED'
      };
    });
  }

  @RequirePermission('welfare:confidential')
  @Get('events/:eventId/welfare/confidential-requests')
  async listConfidentialWelfareRequests(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertEventExists(client, p.tenantId, eventId);
      const orgRes = await client.query<{ wrapped_dek: string }>(
        'SELECT wrapped_dek FROM organisations WHERE id = $1',
        [p.tenantId]
      );
      const dek = this.crypto.unwrapDek(orgRes.rows[0]!.wrapped_dek, p.tenantId);

      const res = await client.query<{
        id: string;
        request_category: string;
        beneficiary_name_ciphertext: string;
        beneficiary_phone_ciphertext: string;
        case_notes_ciphertext: string;
        approved_relief_amount_minor: string;
        status: string;
        created_at: string;
      }>(
        `SELECT id, request_category, beneficiary_name_ciphertext, beneficiary_phone_ciphertext,
                case_notes_ciphertext, approved_relief_amount_minor::text, status, created_at
         FROM welfare_confidential_requests
         WHERE tenant_id = $1 AND event_id = $2
         ORDER BY created_at DESC`,
        [p.tenantId, eventId]
      );

      return res.rows.map((r) => ({
        id: r.id,
        requestCategory: r.request_category,
        beneficiaryName: this.crypto.decryptField(r.beneficiary_name_ciphertext, dek, {
          tenantId: p.tenantId,
          departmentCode: 'WELFARE',
          table: 'welfare_confidential_requests',
          column: 'beneficiary_name_ciphertext'
        }),
        beneficiaryPhone: this.crypto.decryptField(r.beneficiary_phone_ciphertext, dek, {
          tenantId: p.tenantId,
          departmentCode: 'WELFARE',
          table: 'welfare_confidential_requests',
          column: 'beneficiary_phone_ciphertext'
        }),
        confidentialCaseNotes: this.crypto.decryptField(r.case_notes_ciphertext, dek, {
          tenantId: p.tenantId,
          departmentCode: 'WELFARE',
          table: 'welfare_confidential_requests',
          column: 'case_notes_ciphertext'
        }),
        approvedReliefAmountMinor: Number(r.approved_relief_amount_minor),
        status: r.status,
        createdAt: r.created_at
      }));
    });
  }

  // ==========================================================================
  // Pillar 6: Executive Reporting & Accountability (Budgets, Spend & Audit)
  // ==========================================================================

  @RequirePermission('event:manage')
  @Post('events/:eventId/budgets')
  async createBudgetLine(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(CreateBudgetLineSchema, rawBody);
    const budgetId = randomUUID();
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertEventExists(client, p.tenantId, eventId);
      await client.query(
        `INSERT INTO budget_lines (
          id, tenant_id, event_id, department_code, line_title, currency_code, allocated_amount_minor
        ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          budgetId,
          p.tenantId,
          eventId,
          input.departmentCode,
          input.lineTitle,
          input.currencyCode,
          input.allocatedAmountMinor
        ]
      );
      return { id: budgetId, spentApprovedMinor: 0, ...input };
    });
  }

  @RequirePermission('executive:view')
  @Get('events/:eventId/budgets')
  async listBudgetLines(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertEventExists(client, p.tenantId, eventId);
      const res = await client.query<{
        id: string;
        department_code: string;
        line_title: string;
        currency_code: string;
        allocated_amount_minor: string;
        spent_approved_minor: string;
      }>(
        `SELECT id, department_code, line_title, currency_code,
                allocated_amount_minor::text, spent_approved_minor::text
         FROM budget_lines WHERE tenant_id = $1 AND event_id = $2
         ORDER BY department_code ASC, line_title ASC`,
        [p.tenantId, eventId]
      );
      return res.rows.map((b) => ({
        id: b.id,
        departmentCode: b.department_code,
        lineTitle: b.line_title,
        currencyCode: b.currency_code,
        allocatedAmountMinor: Number(b.allocated_amount_minor),
        spentApprovedMinor: Number(b.spent_approved_minor),
        remainingAmountMinor: Number(b.allocated_amount_minor) - Number(b.spent_approved_minor)
      }));
    });
  }

  @RequirePermission('command:operate')
  @Post('events/:eventId/expenditures')
  async createExpenditure(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(CreateExpenditureRecordSchema, rawBody);
    const expId = randomUUID();
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const blRes = await client.query<{
        department_code: string;
        allocated_amount_minor: string;
        spent_approved_minor: string;
      }>(
        `SELECT department_code, allocated_amount_minor::text, spent_approved_minor::text
         FROM budget_lines WHERE id = $1 AND event_id = $2 AND tenant_id = $3`,
        [input.budgetLineId, eventId, p.tenantId]
      );
      const bl = blRes.rows[0];
      if (!bl) {
        throw new NotFoundException('Budget line not found');
      }
      if (
        Number(bl.spent_approved_minor) + input.amountMinor >
        Number(bl.allocated_amount_minor)
      ) {
        throw new ConflictException('Expenditure exceeds remaining allocated budget line ceiling');
      }
      await client.query(
        `INSERT INTO expenditure_records (
          id, tenant_id, event_id, budget_line_id, department_code,
          vendor_or_payee, description, amount_minor, receipt_reference
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          expId,
          p.tenantId,
          eventId,
          input.budgetLineId,
          bl.department_code,
          input.vendorOrPayee,
          input.description,
          input.amountMinor,
          input.receiptReference
        ]
      );
      return { id: expId, departmentCode: bl.department_code, approvalStatus: 'PENDING', ...input };
    });
  }

  @RequirePermission('executive:view')
  @Get('events/:eventId/expenditures')
  async listExpenditures(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertEventExists(client, p.tenantId, eventId);
      const res = await client.query<{
        id: string;
        budget_line_id: string;
        department_code: string;
        vendor_or_payee: string;
        description: string;
        amount_minor: string;
        receipt_reference: string;
        approval_status: string;
        review_note: string | null;
        created_at: string;
      }>(
        `SELECT id, budget_line_id, department_code, vendor_or_payee, description,
                amount_minor::text, receipt_reference, approval_status, review_note, created_at
         FROM expenditure_records WHERE tenant_id = $1 AND event_id = $2
         ORDER BY created_at DESC`,
        [p.tenantId, eventId]
      );
      return res.rows.map((e) => ({
        id: e.id,
        budgetLineId: e.budget_line_id,
        departmentCode: e.department_code,
        vendorOrPayee: e.vendor_or_payee,
        description: e.description,
        amountMinor: Number(e.amount_minor),
        receiptReference: e.receipt_reference,
        approvalStatus: e.approval_status,
        reviewNote: e.review_note,
        createdAt: e.created_at
      }));
    });
  }

  @RequirePermission('budget:approve')
  @Post('events/:eventId/expenditures/:expenditureId/approve')
  async approveExpenditure(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Param('expenditureId', ParseUUIDPipe) expenditureId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(ApproveExpenditureSchema, rawBody);
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const expRes = await client.query<{
        budget_line_id: string;
        amount_minor: string;
        approval_status: string;
        department_code: string;
      }>(
        `SELECT budget_line_id, amount_minor::text, approval_status, department_code
         FROM expenditure_records
         WHERE id = $1 AND event_id = $2 AND tenant_id = $3 FOR UPDATE`,
        [expenditureId, eventId, p.tenantId]
      );
      const exp = expRes.rows[0];
      if (!exp) {
        throw new NotFoundException('Expenditure record not found');
      }
      if (exp.approval_status !== 'PENDING') {
        throw new ConflictException(`Expenditure already ${exp.approval_status}`);
      }

      if (input.approvalStatus === 'APPROVED') {
        const blRes = await client.query<{
          allocated_amount_minor: string;
          spent_approved_minor: string;
        }>(
          `SELECT allocated_amount_minor::text, spent_approved_minor::text
           FROM budget_lines WHERE id = $1 AND event_id = $2 AND tenant_id = $3 FOR UPDATE`,
          [exp.budget_line_id, eventId, p.tenantId]
        );
        const bl = blRes.rows[0];
        if (!bl) {
          throw new NotFoundException('Associated budget line not found');
        }
        const nextSpent = Number(bl.spent_approved_minor) + Number(exp.amount_minor);
        if (nextSpent > Number(bl.allocated_amount_minor)) {
          throw new ConflictException(
            'Approving this expenditure would exceed the allocated budget line ceiling'
          );
        }
        await client.query(
          `UPDATE budget_lines
           SET spent_approved_minor = $1
           WHERE id = $2 AND tenant_id = $3`,
          [nextSpent, exp.budget_line_id, p.tenantId]
        );
      }

      await client.query(
        `UPDATE expenditure_records
         SET approval_status = $1, approved_by_user_id = $2, review_note = $3, reviewed_at = now()
         WHERE id = $4`,
        [input.approvalStatus, p.userId, input.reviewNote ?? null, expenditureId]
      );

      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        departmentCode: exp.department_code,
        action: `EXPENDITURE_${input.approvalStatus}`,
        targetType: 'expenditure_record',
        targetId: expenditureId,
        metadata: { amountMinor: Number(exp.amount_minor) }
      });

      return { expenditureId, approvalStatus: input.approvalStatus };
    });
  }

  @RequirePermission('executive:view')
  @Get('events/:eventId/executive-report')
  async getExecutiveAccountabilityReport(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const evRes = await client.query<{
        id: string;
        name: string;
        slug: string;
        start_date: string;
        end_date: string;
        expected_attendance: number;
      }>(
        `SELECT id, name, slug, start_date::text, end_date::text, expected_attendance
         FROM events WHERE id = $1 AND tenant_id = $2`,
        [eventId, p.tenantId]
      );
      const ev = evRes.rows[0];
      if (!ev) {
        throw new NotFoundException('Event not found');
      }

      const delegatesSummary = await client.query<{
        total_registered: string;
        vip_count: string;
        branches_count: string;
      }>(
        `SELECT COUNT(*)::text AS total_registered,
                COUNT(*) FILTER (WHERE category IN ('VIP', 'SPECIAL_GUEST', 'CLERGY'))::text AS vip_count,
                COUNT(DISTINCT branch_or_church)::text AS branches_count
         FROM delegates WHERE tenant_id = $1 AND event_id = $2`,
        [p.tenantId, eventId]
      );

      const branchBreakdown = await client.query<{
        branch_or_church: string;
        delegate_count: string;
      }>(
        `SELECT branch_or_church, COUNT(*)::text AS delegate_count
         FROM delegates WHERE tenant_id = $1 AND event_id = $2
         GROUP BY branch_or_church ORDER BY COUNT(*) DESC LIMIT 10`,
        [p.tenantId, eventId]
      );

      const attendanceSummary = await client.query<{
        total_checkins: string;
        unique_attendees: string;
        offline_synced_checkins: string;
      }>(
        `SELECT COUNT(*)::text AS total_checkins,
                COUNT(DISTINCT badge_id)::text AS unique_attendees,
                COUNT(*) FILTER (WHERE source_mode = 'OFFLINE_SYNC')::text AS offline_synced_checkins
         FROM attendance_checkins WHERE tenant_id = $1 AND event_id = $2`,
        [p.tenantId, eventId]
      );

      const volunteerSummary = await client.query<{
        deployed_volunteers: string;
        team_leaders: string;
      }>(
        `SELECT COUNT(*)::text AS deployed_volunteers,
                COUNT(*) FILTER (WHERE is_team_leader = true)::text AS team_leaders
         FROM volunteer_deployments WHERE tenant_id = $1 AND event_id = $2`,
        [p.tenantId, eventId]
      );

      const shiftPerformance = await client.query<{
        total_assignments: string;
        fulfilled_assignments: string;
      }>(
        `SELECT COUNT(*)::text AS total_assignments,
                COUNT(*) FILTER (WHERE attendance_status IN ('CHECKED_IN', 'COMPLETED'))::text AS fulfilled_assignments
         FROM duty_shift_assignments WHERE tenant_id = $1 AND event_id = $2`,
        [p.tenantId, eventId]
      );

      const budgetByDept = await client.query<{
        department_code: string;
        allocated_minor: string;
        spent_minor: string;
      }>(
        `SELECT department_code,
                COALESCE(SUM(allocated_amount_minor), 0)::text AS allocated_minor,
                COALESCE(SUM(spent_approved_minor), 0)::text AS spent_minor
         FROM budget_lines WHERE tenant_id = $1 AND event_id = $2
         GROUP BY department_code ORDER BY department_code ASC`,
        [p.tenantId, eventId]
      );

      const resourceUtilisation = await client.query<{
        total_initial_units: string;
        total_remaining_units: string;
        beneficiary_redemptions: string;
      }>(
        `SELECT COALESCE(SUM(initial_quantity), 0)::text AS total_initial_units,
                COALESCE(SUM(remaining_quantity), 0)::text AS total_remaining_units,
                (SELECT COUNT(*)::text FROM welfare_distributions wd WHERE wd.tenant_id = $1 AND wd.event_id = $2) AS beneficiary_redemptions
         FROM welfare_inventory_items WHERE tenant_id = $1 AND event_id = $2`,
        [p.tenantId, eventId]
      );

      const confidentialRollupsRes = await client.query<{ rollup: Record<string, unknown> }>(
        'SELECT get_executive_confidential_rollups($1) AS rollup',
        [eventId]
      );

      // Verify full tenant HMAC-SHA256 hash-chained audit ledger integrity
      const auditRows = await client.query<{
        sequence_no: string;
        prev_hash: string;
        entry_hash: string;
        actor_user_id: string | null;
        department_code: string | null;
        action: string;
        target_type: string;
        target_id: string;
        metadata_json: Record<string, unknown>;
        metadata_canonical: string | null;
        created_at: Date;
      }>(
        `SELECT sequence_no, prev_hash, entry_hash, actor_user_id, department_code,
                action, target_type, target_id, metadata_json, metadata_canonical, created_at
         FROM audit_events WHERE tenant_id = $1 ORDER BY sequence_no ASC`,
        [p.tenantId]
      );

      const chainVerification = verifyAuditChain(
        this.config.auditHmacHex,
        auditRows.rows.map((r) => {
          const sortedMeta = Object.keys(r.metadata_json ?? {})
            .sort()
            .reduce<Record<string, unknown>>((acc, k) => {
              acc[k] = r.metadata_json[k];
              return acc;
            }, {});
          return {
            tenantId: p.tenantId,
            sequenceNo: Number(r.sequence_no),
            prevHash: r.prev_hash,
            entryHash: r.entry_hash,
            actorUserId: r.actor_user_id,
            departmentCode: r.department_code,
            action: r.action,
            targetType: r.target_type,
            targetId: r.target_id,
            // Prefer the exact HMAC-signed canonical string; fall back to the
            // jsonb reconstruction only for rows written before that column existed.
            metadataCanonicalJson: r.metadata_canonical ?? JSON.stringify(sortedMeta),
            createdAtIso: r.created_at.toISOString()
          };
        })
      );

      const delRow = delegatesSummary.rows[0]!;
      const attRow = attendanceSummary.rows[0]!;
      const volRow = volunteerSummary.rows[0]!;
      const shRow = shiftPerformance.rows[0]!;
      const resRow = resourceUtilisation.rows[0]!;
      const totalInitial = Number(resRow.total_initial_units);
      const totalRemaining = Number(resRow.total_remaining_units);

      return {
        event: {
          id: ev.id,
          name: ev.name,
          slug: ev.slug,
          startDate: ev.start_date,
          endDate: ev.end_date,
          expectedAttendance: ev.expected_attendance
        },
        attendanceReport: {
          totalRegisteredDelegates: Number(delRow.total_registered),
          vipAndClergyCount: Number(delRow.vip_count),
          participatingBranchesCount: Number(delRow.branches_count),
          totalSessionCheckins: Number(attRow.total_checkins),
          uniqueCheckedInAttendees: Number(attRow.unique_attendees),
          offlineSyncedCheckins: Number(attRow.offline_synced_checkins),
          topBranches: branchBreakdown.rows.map((b) => ({
            branchOrChurch: b.branch_or_church,
            delegateCount: Number(b.delegate_count)
          }))
        },
        volunteerPerformance: {
          deployedVolunteers: Number(volRow.deployed_volunteers),
          teamLeaders: Number(volRow.team_leaders),
          totalShiftAssignments: Number(shRow.total_assignments),
          fulfilledShiftAssignments: Number(shRow.fulfilled_assignments),
          fulfillmentRatePercent:
            Number(shRow.total_assignments) > 0
              ? Math.round(
                  (Number(shRow.fulfilled_assignments) / Number(shRow.total_assignments)) * 100
                )
              : 100
        },
        financialAccountability: {
          departmentalSpending: budgetByDept.rows.map((b) => ({
            departmentCode: b.department_code,
            allocatedMinor: Number(b.allocated_minor),
            spentApprovedMinor: Number(b.spent_minor),
            utilizationPercent:
              Number(b.allocated_minor) > 0
                ? Math.round((Number(b.spent_minor) / Number(b.allocated_minor)) * 100)
                : 0
          })),
          totalBudgetMinor: budgetByDept.rows.reduce(
            (sum, r) => sum + Number(r.allocated_minor),
            0
          ),
          totalApprovedSpendMinor: budgetByDept.rows.reduce(
            (sum, r) => sum + Number(r.spent_minor),
            0
          )
        },
        resourceUtilisation: {
          totalInitialUnits: totalInitial,
          totalDistributedOrAllocatedUnits: totalInitial - totalRemaining,
          totalRemainingUnits: totalRemaining,
          beneficiaryQrRedemptions: Number(resRow.beneficiary_redemptions)
        },
        privacyPreservingConfidentialRollups: confidentialRollupsRes.rows[0]?.rollup ?? {},
        auditLedgerIntegrity: {
          totalAuditEvents: auditRows.rowCount ?? 0,
          chainValid: chainVerification.valid,
          brokenAtSequence: chainVerification.brokenAtSequence ?? null
        }
      };
    });
  }

  /**
   * Year-over-year analytics across an event's clone lineage.
   * Uses the `cloned_from_event_id` links (set when an event is duplicated) to
   * assemble the connected family of recurring editions, computes the key
   * operational metrics for each edition, and reports deltas against the prior
   * edition — turning the per-event executive report into a longitudinal trend.
   */
  @RequirePermission('executive:view')
  @Get('events/:eventId/executive-report/year-over-year')
  async getYearOverYearReport(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertEventExists(client, p.tenantId, eventId);

      // Walk the clone graph in both directions (ancestors and descendants)
      // to collect every edition in this recurring event's lineage.
      const lineageRes = await client.query<{
        id: string;
        name: string;
        slug: string;
        start_date: string;
        end_date: string;
        expected_attendance: number;
        cloned_from_event_id: string | null;
      }>(
        `WITH RECURSIVE lineage AS (
           SELECT e.id, e.cloned_from_event_id
           FROM events e
           WHERE e.id = $1 AND e.tenant_id = $2
           UNION
           SELECT e2.id, e2.cloned_from_event_id
           FROM events e2
           JOIN lineage l
             ON (e2.id = l.cloned_from_event_id OR e2.cloned_from_event_id = l.id)
           WHERE e2.tenant_id = $2
         )
         SELECT e.id, e.name, e.slug, e.start_date::text, e.end_date::text,
                e.expected_attendance, e.cloned_from_event_id
         FROM events e
         JOIN lineage l ON l.id = e.id
         WHERE e.tenant_id = $2
         ORDER BY e.start_date ASC, e.created_at ASC`,
        [eventId, p.tenantId]
      );

      const lineage = lineageRes.rows;
      const ids = lineage.map((e) => e.id);

      // Per-edition metric aggregates, all strictly tenant-scoped.
      const delegatesAgg = await client.query<{
        event_id: string;
        total_registered: string;
        vip_count: string;
      }>(
        `SELECT event_id, COUNT(*)::text AS total_registered,
                COUNT(*) FILTER (WHERE category IN ('VIP', 'SPECIAL_GUEST', 'CLERGY'))::text AS vip_count
         FROM delegates WHERE tenant_id = $1 AND event_id = ANY($2::uuid[])
         GROUP BY event_id`,
        [p.tenantId, ids]
      );
      const attendanceAgg = await client.query<{
        event_id: string;
        total_checkins: string;
        unique_attendees: string;
      }>(
        `SELECT event_id, COUNT(*)::text AS total_checkins,
                COUNT(DISTINCT badge_id)::text AS unique_attendees
         FROM attendance_checkins WHERE tenant_id = $1 AND event_id = ANY($2::uuid[])
         GROUP BY event_id`,
        [p.tenantId, ids]
      );
      const incidentsAgg = await client.query<{
        event_id: string;
        total_incidents: string;
        resolved_incidents: string;
        high_or_critical: string;
      }>(
        `SELECT event_id, COUNT(*)::text AS total_incidents,
                COUNT(*) FILTER (WHERE status = 'RESOLVED')::text AS resolved_incidents,
                COUNT(*) FILTER (WHERE severity IN ('HIGH', 'CRITICAL'))::text AS high_or_critical
         FROM incidents WHERE tenant_id = $1 AND event_id = ANY($2::uuid[])
         GROUP BY event_id`,
        [p.tenantId, ids]
      );
      const welfareAgg = await client.query<{
        event_id: string;
        redemptions: string;
      }>(
        `SELECT event_id, COUNT(*)::text AS redemptions
         FROM welfare_distributions WHERE tenant_id = $1 AND event_id = ANY($2::uuid[])
         GROUP BY event_id`,
        [p.tenantId, ids]
      );
      const budgetAgg = await client.query<{
        event_id: string;
        allocated_minor: string;
        spent_minor: string;
      }>(
        `SELECT event_id,
                COALESCE(SUM(allocated_amount_minor), 0)::text AS allocated_minor,
                COALESCE(SUM(spent_approved_minor), 0)::text AS spent_minor
         FROM budget_lines WHERE tenant_id = $1 AND event_id = ANY($2::uuid[])
         GROUP BY event_id`,
        [p.tenantId, ids]
      );

      const byId = <R extends { event_id: string }>(res: { rows: R[] }) =>
        new Map(res.rows.map((r) => [r.event_id, r]));
      const delMap = byId(delegatesAgg);
      const attMap = byId(attendanceAgg);
      const incMap = byId(incidentsAgg);
      const welMap = byId(welfareAgg);
      const budMap = byId(budgetAgg);

      const timeline = lineage.map((ev) => {
        const del = delMap.get(ev.id);
        const att = attMap.get(ev.id);
        const inc = incMap.get(ev.id);
        const wel = welMap.get(ev.id);
        const bud = budMap.get(ev.id);
        const totalRegistered = Number(del?.total_registered ?? 0);
        const uniqueAttendees = Number(att?.unique_attendees ?? 0);
        return {
          eventId: ev.id,
          name: ev.name,
          slug: ev.slug,
          startDate: ev.start_date,
          endDate: ev.end_date,
          isClone: ev.cloned_from_event_id !== null,
          expectedAttendance: ev.expected_attendance,
          metrics: {
            totalRegisteredDelegates: totalRegistered,
            vipAndClergyCount: Number(del?.vip_count ?? 0),
            totalSessionCheckins: Number(att?.total_checkins ?? 0),
            uniqueCheckedInAttendees: uniqueAttendees,
            attendanceVsExpectedPercent:
              ev.expected_attendance > 0
                ? Math.round((uniqueAttendees / ev.expected_attendance) * 100)
                : 0,
            totalIncidents: Number(inc?.total_incidents ?? 0),
            resolvedIncidents: Number(inc?.resolved_incidents ?? 0),
            highOrCriticalIncidents: Number(inc?.high_or_critical ?? 0),
            welfareRedemptions: Number(wel?.redemptions ?? 0),
            budgetAllocatedMinor: Number(bud?.allocated_minor ?? 0),
            budgetSpentApprovedMinor: Number(bud?.spent_minor ?? 0)
          }
        };
      });

      const pct = (curr: number, prev: number): number | null =>
        prev > 0 ? Math.round(((curr - prev) / prev) * 100) : null;

      const currentIndex = timeline.findIndex((t) => t.eventId === eventId);
      const current = timeline[currentIndex];
      const previous = currentIndex > 0 ? timeline[currentIndex - 1] : null;

      const comparisonToPreviousEdition =
        current && previous
          ? {
              previousEditionId: previous.eventId,
              previousEditionName: previous.name,
              registeredDelegatesDeltaPercent: pct(
                current.metrics.totalRegisteredDelegates,
                previous.metrics.totalRegisteredDelegates
              ),
              uniqueAttendeesDeltaPercent: pct(
                current.metrics.uniqueCheckedInAttendees,
                previous.metrics.uniqueCheckedInAttendees
              ),
              incidentsDeltaPercent: pct(
                current.metrics.totalIncidents,
                previous.metrics.totalIncidents
              ),
              budgetSpendDeltaPercent: pct(
                current.metrics.budgetSpentApprovedMinor,
                previous.metrics.budgetSpentApprovedMinor
              )
            }
          : null;

      return {
        currentEventId: eventId,
        editionsInLineage: timeline.length,
        timeline,
        comparisonToPreviousEdition
      };
    });
  }
}

@Module({
  controllers: [GovernanceController]
})
export class GovernanceModule {}
