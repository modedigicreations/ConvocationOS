import {
  BadRequestException,
  Body,
  ConflictException,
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
import { randomBytes, randomUUID } from 'node:crypto';
import {
  CreateEventSchema,
  CreateEventSessionSchema,
  CreateHostelRoomSchema,
  CreateSopProcedureSchema,
  CreateVenueFacilitySchema,
  DuplicateEventSchema,
  SetEventRegistrationSchema,
  TopUpCommsCreditsSchema,
  UpdatePortalBrandingSchema
} from '@convocationos/contracts';
import { generateEventBadgeKeyPair } from '@convocationos/crypto';
import {
  AuditLedgerService,
  ConvocationAuthGuard,
  CryptoService,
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
    throw new BadRequestException({
      message: 'Validation failed',
      issues: res.error?.issues ?? []
    });
  }
  return res.data;
}

function shiftIsoTimestampByDays(isoString: string, deltaDays: number): string {
  const d = new Date(isoString);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString();
}

function shiftDateStringByDays(ymd: string, deltaDays: number): string {
  const d = new Date(`${ymd}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

/**
 * Derive a short, human-shareable, globally-unique WhatsApp keyword from an
 * event slug. Delegates text this as the first word so one shared WhatsApp
 * number can route to the right event/tenant.
 */
function generateWhatsAppKeyword(slug: string): string {
  const base = slug.replace(/[^a-z0-9]/gi, '').toUpperCase().slice(0, 10) || 'EVENT';
  return `${base}${randomBytes(3).toString('hex').toUpperCase()}`;
}

@UseGuards(ConvocationAuthGuard)
@Controller('api/v1')
export class OrganisationController {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(CryptoService) private readonly crypto: CryptoService,
    @Inject(AuditLedgerService) private readonly audit: AuditLedgerService
  ) {}

  @Get('org')
  async getOrganisation(@Req() req: AuthenticatedRequest) {
    const p = req.principal!;
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const orgRes = await client.query<{
        id: string;
        name: string;
        slug: string;
        portal_tagline: string;
        primary_color_hex: string;
        custom_portal_enabled: boolean;
        subscription_plan: string;
        sms_credits_balance: number;
        whatsapp_credits_balance: number;
        audit_seq: string;
        created_at: string;
      }>(
        `SELECT id, name, slug, portal_tagline, primary_color_hex, custom_portal_enabled,
                subscription_plan, sms_credits_balance, whatsapp_credits_balance, audit_seq, created_at
         FROM organisations WHERE id = $1`,
        [p.tenantId]
      );
      const org = orgRes.rows[0];
      if (!org) {
        throw new NotFoundException('Organisation not found');
      }
      const deptsRes = await client.query<{
        id: string;
        department_code: string;
        display_name: string;
      }>(
        `SELECT id, department_code, display_name
         FROM standing_departments WHERE tenant_id = $1 ORDER BY display_name ASC`,
        [p.tenantId]
      );

      return {
        id: org.id,
        name: org.name,
        slug: org.slug,
        portalTagline: org.portal_tagline,
        primaryColorHex: org.primary_color_hex,
        customPortalEnabled: org.custom_portal_enabled,
        subscriptionPlan: org.subscription_plan,
        smsCreditsBalance: org.sms_credits_balance,
        whatsappCreditsBalance: org.whatsapp_credits_balance,
        auditEventCount: Number(org.audit_seq),
        createdAt: org.created_at,
        standingDepartments: deptsRes.rows.map((d) => ({
          id: d.id,
          departmentCode: d.department_code,
          displayName: d.display_name
        }))
      };
    });
  }

  @RequirePermission('org:manage')
  @Patch('org/branding')
  async updateBranding(@Body() rawBody: unknown, @Req() req: AuthenticatedRequest) {
    const p = req.principal!;
    const input = parseBody(UpdatePortalBrandingSchema, rawBody);
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await client.query(
        `UPDATE organisations
         SET portal_tagline = $1,
             primary_color_hex = $2,
             custom_portal_enabled = $3,
             subscription_plan = $4
         WHERE id = $5`,
        [
          input.portalTagline,
          input.primaryColorHex,
          input.customPortalEnabled,
          input.subscriptionPlan,
          p.tenantId
        ]
      );
      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        action: 'ORG_BRANDING_AND_PLAN_UPDATED',
        targetType: 'organisation',
        targetId: p.tenantId,
        metadata: {
          customPortalEnabled: input.customPortalEnabled,
          subscriptionPlan: input.subscriptionPlan
        }
      });
      return { updated: true };
    });
  }

  @RequirePermission('org:manage')
  @Post('org/credits/topup')
  async topUpCredits(@Body() rawBody: unknown, @Req() req: AuthenticatedRequest) {
    const p = req.principal!;
    const input = parseBody(TopUpCommsCreditsSchema, rawBody);
    if (input.smsCreditsDelta === 0 && input.whatsappCreditsDelta === 0) {
      throw new BadRequestException('At least one credit delta must be positive');
    }
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const res = await client.query<{
        sms_credits_balance: number;
        whatsapp_credits_balance: number;
      }>(
        `UPDATE organisations
         SET sms_credits_balance = sms_credits_balance + $1,
             whatsapp_credits_balance = whatsapp_credits_balance + $2
         WHERE id = $3
         RETURNING sms_credits_balance, whatsapp_credits_balance`,
        [input.smsCreditsDelta, input.whatsappCreditsDelta, p.tenantId]
      );
      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        action: 'COMMS_CREDITS_TOPPED_UP',
        targetType: 'organisation',
        targetId: p.tenantId,
        metadata: {
          smsCreditsDelta: input.smsCreditsDelta,
          whatsappCreditsDelta: input.whatsappCreditsDelta,
          referenceNote: input.referenceNote
        }
      });
      return {
        smsCreditsBalance: res.rows[0]!.sms_credits_balance,
        whatsappCreditsBalance: res.rows[0]!.whatsapp_credits_balance
      };
    });
  }

  @RequirePermission('facility:manage')
  @Post('org/venues')
  async createVenue(@Body() rawBody: unknown, @Req() req: AuthenticatedRequest) {
    const p = req.principal!;
    const input = parseBody(CreateVenueFacilitySchema, rawBody);
    const venueId = randomUUID();
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const dup = await client.query('SELECT 1 FROM venues WHERE tenant_id = $1 AND code = $2', [
        p.tenantId,
        input.code
      ]);
      if ((dup.rowCount ?? 0) > 0) {
        throw new ConflictException(`Venue code ${input.code} already exists`);
      }
      await client.query(
        `INSERT INTO venues (id, tenant_id, name, code, category, campus_name, capacity,
                             accessibility_notes, latitude, longitude)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          venueId,
          p.tenantId,
          input.name,
          input.code,
          input.category,
          input.campusName,
          input.capacity,
          input.accessibilityNotes ?? null,
          input.latitude ?? null,
          input.longitude ?? null
        ]
      );
      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        action: 'VENUE_FACILITY_CREATED',
        targetType: 'venue',
        targetId: venueId,
        metadata: { code: input.code, category: input.category, capacity: input.capacity }
      });
      return { id: venueId, ...input };
    });
  }

  @Get('org/venues')
  async listVenues(@Req() req: AuthenticatedRequest) {
    const p = req.principal!;
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const res = await client.query<{
        id: string;
        name: string;
        code: string;
        category: string;
        campus_name: string;
        capacity: number;
        accessibility_notes: string | null;
        latitude: number | null;
        longitude: number | null;
      }>(
        `SELECT id, name, code, category, campus_name, capacity, accessibility_notes,
                latitude, longitude
         FROM venues WHERE tenant_id = $1 ORDER BY campus_name ASC, name ASC`,
        [p.tenantId]
      );
      return res.rows.map((v) => ({
        id: v.id,
        name: v.name,
        code: v.code,
        category: v.category,
        campusName: v.campus_name,
        capacity: v.capacity,
        accessibilityNotes: v.accessibility_notes,
        latitude: v.latitude,
        longitude: v.longitude
      }));
    });
  }

  @RequirePermission('facility:manage')
  @Post('org/hostel-rooms')
  async createHostelRoom(@Body() rawBody: unknown, @Req() req: AuthenticatedRequest) {
    const p = req.principal!;
    const input = parseBody(CreateHostelRoomSchema, rawBody);
    const roomId = randomUUID();
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const venueRes = await client.query<{ category: string }>(
        'SELECT category FROM venues WHERE id = $1 AND tenant_id = $2',
        [input.venueId, p.tenantId]
      );
      const parentVenue = venueRes.rows[0];
      if (!parentVenue) {
        throw new NotFoundException('Parent venue not found');
      }
      if (parentVenue.category !== 'HOSTEL' && parentVenue.category !== 'CAMP') {
        throw new BadRequestException(
          `Hostel rooms can only be attached to HOSTEL or CAMP facilities (got ${parentVenue.category})`
        );
      }
      await client.query(
        `INSERT INTO hostel_rooms (id, tenant_id, venue_id, room_label, gender_allocation, bed_capacity, is_accessible)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          roomId,
          p.tenantId,
          input.venueId,
          input.roomLabel,
          input.genderAllocation,
          input.bedCapacity,
          input.isAccessible
        ]
      );
      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        departmentCode: 'ACCOMMODATION',
        action: 'HOSTEL_ROOM_CREATED',
        targetType: 'hostel_room',
        targetId: roomId,
        metadata: { roomLabel: input.roomLabel, bedCapacity: input.bedCapacity }
      });
      return { id: roomId, ...input };
    });
  }

  @Get('org/hostel-rooms')
  async listHostelRooms(@Req() req: AuthenticatedRequest) {
    const p = req.principal!;
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const res = await client.query<{
        id: string;
        venue_id: string;
        venue_name: string;
        room_label: string;
        gender_allocation: string;
        bed_capacity: number;
        is_accessible: boolean;
      }>(
        `SELECT r.id, r.venue_id, v.name AS venue_name, r.room_label,
                r.gender_allocation, r.bed_capacity, r.is_accessible
         FROM hostel_rooms r
         JOIN venues v ON v.id = r.venue_id
         WHERE r.tenant_id = $1
         ORDER BY v.name ASC, r.room_label ASC`,
        [p.tenantId]
      );
      return res.rows.map((r) => ({
        id: r.id,
        venueId: r.venue_id,
        venueName: r.venue_name,
        roomLabel: r.room_label,
        genderAllocation: r.gender_allocation,
        bedCapacity: r.bed_capacity,
        isAccessible: r.is_accessible
      }));
    });
  }

  @RequirePermission('org:manage')
  @Post('org/sops')
  async createSop(@Body() rawBody: unknown, @Req() req: AuthenticatedRequest) {
    const p = req.principal!;
    const input = parseBody(CreateSopProcedureSchema, rawBody);
    const sopId = randomUUID();
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await client.query(
        `INSERT INTO sop_procedures (id, tenant_id, department_code, title, checklist_items, version_label)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
        [
          sopId,
          p.tenantId,
          input.departmentCode,
          input.title,
          JSON.stringify(input.checklistItems),
          input.versionLabel
        ]
      );
      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        departmentCode: input.departmentCode,
        action: 'SOP_PROCEDURE_PUBLISHED',
        targetType: 'sop_procedure',
        targetId: sopId,
        metadata: { title: input.title, versionLabel: input.versionLabel }
      });
      return { id: sopId, ...input };
    });
  }

  @Get('org/sops')
  async listSops(@Req() req: AuthenticatedRequest) {
    const p = req.principal!;
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const res = await client.query<{
        id: string;
        department_code: string;
        title: string;
        checklist_items: string[];
        version_label: string;
        created_at: string;
      }>(
        `SELECT id, department_code, title, checklist_items, version_label, created_at
         FROM sop_procedures WHERE tenant_id = $1 ORDER BY department_code ASC, created_at DESC`,
        [p.tenantId]
      );
      return res.rows.map((s) => ({
        id: s.id,
        departmentCode: s.department_code,
        title: s.title,
        checklistItems: s.checklist_items,
        versionLabel: s.version_label,
        createdAt: s.created_at
      }));
    });
  }

  // ==========================================================================
  // Convention Projects & Reusable Event Template Duplication
  // ==========================================================================

  @RequirePermission('event:manage')
  @Post('events')
  async createEvent(@Body() rawBody: unknown, @Req() req: AuthenticatedRequest) {
    const p = req.principal!;
    const input = parseBody(CreateEventSchema, rawBody);
    const eventId = randomUUID();
    const keypair = generateEventBadgeKeyPair();
    const wrappedPriv = this.crypto.wrapRootSecret(
      keypair.privateKeyPkcs8Base64,
      `event-ed25519:${eventId}`
    );
    const whatsappKeyword = generateWhatsAppKeyword(input.slug);

    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const dup = await client.query('SELECT 1 FROM events WHERE tenant_id = $1 AND slug = $2', [
        p.tenantId,
        input.slug
      ]);
      if ((dup.rowCount ?? 0) > 0) {
        throw new ConflictException(`Event slug ${input.slug} already exists`);
      }

      for (const vid of input.venueIds) {
        const vRes = await client.query('SELECT 1 FROM venues WHERE id = $1 AND tenant_id = $2', [
          vid,
          p.tenantId
        ]);
        if (vRes.rowCount === 0) {
          throw new BadRequestException(`Venue ${vid} does not belong to organisation`);
        }
      }

      await client.query(
        `INSERT INTO events (
          id, tenant_id, name, slug, theme, start_date, end_date, expected_attendance,
          active_departments, public_registration_open, badge_public_key_spki,
          badge_private_key_ciphertext, created_by_user_id, whatsapp_keyword
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [
          eventId,
          p.tenantId,
          input.name,
          input.slug,
          input.theme ?? null,
          input.startDate,
          input.endDate,
          input.expectedAttendance,
          input.activeDepartments,
          input.publicRegistrationOpen,
          keypair.publicKeySpkiBase64,
          wrappedPriv,
          p.userId,
          whatsappKeyword
        ]
      );

      for (const vid of input.venueIds) {
        await client.query(
          `INSERT INTO event_venues (tenant_id, event_id, venue_id)
           VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
          [p.tenantId, eventId, vid]
        );
      }

      for (const deptCode of input.activeDepartments) {
        await client.query(
          `INSERT INTO department_status_reports (tenant_id, event_id, department_code, status, headline)
           VALUES ($1, $2, $3, 'REPORTING_PENDING', 'Awaiting initial department readiness check-in')
           ON CONFLICT (event_id, department_code) DO NOTHING`,
          [p.tenantId, eventId, deptCode]
        );
      }

      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        action: 'CONVENTION_EVENT_CREATED',
        targetType: 'event',
        targetId: eventId,
        metadata: { slug: input.slug, venuesLinked: input.venueIds.length }
      });

      return {
        id: eventId,
        name: input.name,
        slug: input.slug,
        theme: input.theme ?? null,
        startDate: input.startDate,
        endDate: input.endDate,
        expectedAttendance: input.expectedAttendance,
        activeDepartments: input.activeDepartments,
        publicRegistrationOpen: input.publicRegistrationOpen,
        badgePublicKeySpki: keypair.publicKeySpkiBase64,
        whatsappKeyword
      };
    });
  }

  @Patch('events/:eventId/registration')
  async setEventRegistration(
    @Param('eventId') eventId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(SetEventRegistrationSchema, rawBody);
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const upd = await client.query<{
        id: string;
        name: string;
        slug: string;
        public_registration_open: boolean;
      }>(
        `UPDATE events SET public_registration_open = $1
         WHERE id = $2 AND tenant_id = $3
         RETURNING id, name, slug, public_registration_open`,
        [input.open, eventId, p.tenantId]
      );
      if ((upd.rowCount ?? 0) === 0) {
        throw new NotFoundException('Event not found');
      }
      const row = upd.rows[0]!;

      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        action: input.open
          ? 'EVENT_PUBLIC_REGISTRATION_OPENED'
          : 'EVENT_PUBLIC_REGISTRATION_CLOSED',
        targetType: 'event',
        targetId: eventId,
        metadata: { slug: row.slug }
      });

      return {
        id: row.id,
        name: row.name,
        slug: row.slug,
        publicRegistrationOpen: row.public_registration_open
      };
    });
  }

  @Get('events')
  async listEvents(@Req() req: AuthenticatedRequest) {
    const p = req.principal!;
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const res = await client.query<{
        id: string;
        name: string;
        slug: string;
        theme: string | null;
        start_date: string;
        end_date: string;
        expected_attendance: number;
        active_departments: string[];
        public_registration_open: boolean;
        badge_public_key_spki: string;
        cloned_from_event_id: string | null;
        status: string;
        whatsapp_keyword: string | null;
      }>(
        `SELECT id, name, slug, theme, start_date::text, end_date::text, expected_attendance,
                active_departments, public_registration_open, badge_public_key_spki,
                cloned_from_event_id, status, whatsapp_keyword
         FROM events WHERE tenant_id = $1 ORDER BY start_date DESC, created_at DESC`,
        [p.tenantId]
      );
      return res.rows.map((e) => ({
        id: e.id,
        name: e.name,
        slug: e.slug,
        theme: e.theme,
        startDate: e.start_date,
        endDate: e.end_date,
        expectedAttendance: e.expected_attendance,
        activeDepartments: e.active_departments,
        publicRegistrationOpen: e.public_registration_open,
        badgePublicKeySpki: e.badge_public_key_spki,
        clonedFromEventId: e.cloned_from_event_id,
        status: e.status,
        whatsappKeyword: e.whatsapp_keyword
      }));
    });
  }

  @RequirePermission('event:manage')
  @Post('events/:eventId/sessions')
  async createSession(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(CreateEventSessionSchema, rawBody);
    const sessionId = randomUUID();
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const ev = await client.query('SELECT 1 FROM events WHERE id = $1 AND tenant_id = $2', [
        eventId,
        p.tenantId
      ]);
      if (ev.rowCount === 0) {
        throw new NotFoundException('Event not found');
      }
      const linkedVenue = await client.query(
        'SELECT 1 FROM event_venues WHERE tenant_id = $1 AND event_id = $2 AND venue_id = $3',
        [p.tenantId, eventId, input.venueId]
      );
      if (linkedVenue.rowCount === 0) {
        throw new BadRequestException('Venue is not linked to this convention event');
      }
      await client.query(
        `INSERT INTO event_sessions (
          id, tenant_id, event_id, venue_id, title, session_date, day_number, period, starts_at, ends_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          sessionId,
          p.tenantId,
          eventId,
          input.venueId,
          input.title,
          input.sessionDate,
          input.dayNumber,
          input.period,
          input.startsAtIso,
          input.endsAtIso
        ]
      );
      return { id: sessionId, eventId, ...input };
    });
  }

  @Get('events/:eventId/sessions')
  async listSessions(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const ev = await client.query('SELECT 1 FROM events WHERE id = $1 AND tenant_id = $2', [
        eventId,
        p.tenantId
      ]);
      if (ev.rowCount === 0) {
        throw new NotFoundException('Event not found');
      }
      const res = await client.query<{
        id: string;
        venue_id: string;
        venue_name: string;
        title: string;
        session_date: string;
        day_number: number;
        period: string;
        starts_at: string;
        ends_at: string;
      }>(
        `SELECT s.id, s.venue_id, v.name AS venue_name, s.title, s.session_date::text,
                s.day_number, s.period, s.starts_at, s.ends_at
         FROM event_sessions s
         JOIN venues v ON v.id = s.venue_id
         WHERE s.tenant_id = $1 AND s.event_id = $2
         ORDER BY s.day_number ASC, s.starts_at ASC`,
        [p.tenantId, eventId]
      );
      return res.rows.map((s) => ({
        id: s.id,
        venueId: s.venue_id,
        venueName: s.venue_name,
        title: s.title,
        sessionDate: s.session_date,
        dayNumber: s.day_number,
        period: s.period,
        startsAtIso: s.starts_at,
        endsAtIso: s.ends_at
      }));
    });
  }

  @RequirePermission('event:duplicate')
  @Post('events/:eventId/duplicate')
  async duplicateEvent(
    @Param('eventId', ParseUUIDPipe) sourceEventId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(DuplicateEventSchema, rawBody);
    const newEventId = randomUUID();
    const keypair = generateEventBadgeKeyPair();
    const wrappedPriv = this.crypto.wrapRootSecret(
      keypair.privateKeyPkcs8Base64,
      `event-ed25519:${newEventId}`
    );
    const whatsappKeyword = generateWhatsAppKeyword(input.newSlug);

    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const srcRes = await client.query<{
        id: string;
        start_date: string;
        expected_attendance: number;
        active_departments: string[];
      }>(
        `SELECT id, start_date::text, expected_attendance, active_departments
         FROM events WHERE id = $1 AND tenant_id = $2`,
        [sourceEventId, p.tenantId]
      );
      const src = srcRes.rows[0];
      if (!src) {
        throw new NotFoundException('Source convention template not found');
      }

      const dupSlug = await client.query(
        'SELECT 1 FROM events WHERE tenant_id = $1 AND slug = $2',
        [p.tenantId, input.newSlug]
      );
      if ((dupSlug.rowCount ?? 0) > 0) {
        throw new ConflictException(`Target slug ${input.newSlug} already exists`);
      }

      const oldStartMs = new Date(`${src.start_date}T00:00:00.000Z`).getTime();
      const newStartMs = new Date(`${input.newStartDate}T00:00:00.000Z`).getTime();
      const deltaDays = Math.round((newStartMs - oldStartMs) / 86_400_000);

      await client.query(
        `INSERT INTO events (
          id, tenant_id, name, slug, theme, start_date, end_date, expected_attendance,
          active_departments, public_registration_open, badge_public_key_spki,
          badge_private_key_ciphertext, cloned_from_event_id, created_by_user_id, whatsapp_keyword
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
        [
          newEventId,
          p.tenantId,
          input.newName,
          input.newSlug,
          input.newTheme ?? null,
          input.newStartDate,
          input.newEndDate,
          src.expected_attendance,
          src.active_departments,
          input.publicRegistrationOpen,
          keypair.publicKeySpkiBase64,
          wrappedPriv,
          sourceEventId,
          p.userId,
          whatsappKeyword
        ]
      );

      // Copy linked venues
      await client.query(
        `INSERT INTO event_venues (tenant_id, event_id, venue_id)
         SELECT tenant_id, $1, venue_id FROM event_venues
         WHERE tenant_id = $2 AND event_id = $3`,
        [newEventId, p.tenantId, sourceEventId]
      );

      // Initialize fresh department readiness statuses
      for (const deptCode of src.active_departments) {
        await client.query(
          `INSERT INTO department_status_reports (tenant_id, event_id, department_code, status, headline)
           VALUES ($1, $2, $3, 'REPORTING_PENDING', 'Cloned from previous convention template')`,
          [p.tenantId, newEventId, deptCode]
        );
      }

      let copiedSessions = 0;
      if (input.copySessions) {
        const sessRes = await client.query<{
          venue_id: string;
          title: string;
          session_date: string;
          day_number: number;
          period: string;
          starts_at: string;
          ends_at: string;
        }>(
          `SELECT venue_id, title, session_date::text, day_number, period,
                  starts_at::text, ends_at::text
           FROM event_sessions WHERE tenant_id = $1 AND event_id = $2`,
          [p.tenantId, sourceEventId]
        );
        for (const s of sessRes.rows) {
          await client.query(
            `INSERT INTO event_sessions (
              tenant_id, event_id, venue_id, title, session_date, day_number, period, starts_at, ends_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [
              p.tenantId,
              newEventId,
              s.venue_id,
              s.title,
              shiftDateStringByDays(s.session_date, deltaDays),
              s.day_number,
              s.period,
              shiftIsoTimestampByDays(s.starts_at, deltaDays),
              shiftIsoTimestampByDays(s.ends_at, deltaDays)
            ]
          );
          copiedSessions += 1;
        }
      }

      let copiedShiftTemplates = 0;
      if (input.copyShiftTemplates) {
        const shiftsRes = await client.query<{
          department_code: string;
          team_name: string;
          venue_id: string;
          shift_title: string;
          shift_date: string;
          starts_at: string;
          ends_at: string;
          required_headcount: number;
        }>(
          `SELECT department_code, team_name, venue_id, shift_title, shift_date::text,
                  starts_at::text, ends_at::text, required_headcount
           FROM duty_shifts WHERE tenant_id = $1 AND event_id = $2`,
          [p.tenantId, sourceEventId]
        );
        for (const sh of shiftsRes.rows) {
          await client.query(
            `INSERT INTO duty_shifts (
              tenant_id, event_id, department_code, team_name, venue_id,
              shift_title, shift_date, starts_at, ends_at, required_headcount
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [
              p.tenantId,
              newEventId,
              sh.department_code,
              sh.team_name,
              sh.venue_id,
              sh.shift_title,
              shiftDateStringByDays(sh.shift_date, deltaDays),
              shiftIsoTimestampByDays(sh.starts_at, deltaDays),
              shiftIsoTimestampByDays(sh.ends_at, deltaDays),
              sh.required_headcount
            ]
          );
          copiedShiftTemplates += 1;
        }
      }

      let copiedBudgets = 0;
      if (input.copyBudgetLines) {
        const budRes = await client.query(
          `INSERT INTO budget_lines (tenant_id, event_id, department_code, line_title, currency_code, allocated_amount_minor, spent_approved_minor)
           SELECT tenant_id, $1, department_code, line_title, currency_code, allocated_amount_minor, 0
           FROM budget_lines WHERE tenant_id = $2 AND event_id = $3`,
          [newEventId, p.tenantId, sourceEventId]
        );
        copiedBudgets = budRes.rowCount ?? 0;
      }

      let copiedWelfareItems = 0;
      if (input.copyWelfareSupplyPlan) {
        const welRes = await client.query(
          `INSERT INTO welfare_inventory_items (
            tenant_id, event_id, sku_code, item_name, category, unit_label, initial_quantity, remaining_quantity
          )
          SELECT tenant_id, $1, sku_code, item_name, category, unit_label, initial_quantity, initial_quantity
          FROM welfare_inventory_items WHERE tenant_id = $2 AND event_id = $3`,
          [newEventId, p.tenantId, sourceEventId]
        );
        copiedWelfareItems = welRes.rowCount ?? 0;
      }

      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        action: 'CONVENTION_TEMPLATE_DUPLICATED',
        targetType: 'event',
        targetId: newEventId,
        metadata: {
          sourceEventId,
          copiedSessions,
          copiedShiftTemplates,
          copiedBudgets,
          copiedWelfareItems
        }
      });

      return {
        id: newEventId,
        name: input.newName,
        slug: input.newSlug,
        clonedFromEventId: sourceEventId,
        badgePublicKeySpki: keypair.publicKeySpkiBase64,
        whatsappKeyword,
        copiedSummary: {
          sessions: copiedSessions,
          shiftTemplates: copiedShiftTemplates,
          budgetLines: copiedBudgets,
          welfareSupplyItems: copiedWelfareItems
        }
      };
    });
  }
}

@Module({
  controllers: [OrganisationController]
})
export class OrganisationModule {}
