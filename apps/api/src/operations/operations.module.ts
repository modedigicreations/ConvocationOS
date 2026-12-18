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
  Req,
  UseGuards
} from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import {
  AccreditVipDelegateSchema,
  AddTransportManifestPassengerSchema,
  AllocateHostelRoomSchema,
  ClockInVolunteerShiftSchema,
  CreateAccommodationRequestSchema,
  CreateDutyShiftSchema,
  CreateStandingVolunteerSchema,
  CreateTransportScheduleSchema,
  DeployVolunteerToEventSchema,
  GroupRegistrationSchema,
  isSafeguardingSensitiveDepartment,
  OfflineSyncBatchSchema,
  QrBadgeClaimsSchema,
  RecordAttendanceCheckinSchema,
  RegisterDelegateItemSchema,
  UpdateTransportRunStatusSchema,
  VerifyVolunteerSchema,
  type BadgeCategory,
  type DepartmentCode,
  type OfflineSyncMutationReceipt,
  type QrBadgeClaims
} from '@convocationos/contracts';
import {
  computePhoneBlindIndex,
  generateOpaqueToken,
  signQrBadgeToken,
  verifyQrBadgeToken
} from '@convocationos/crypto';
import { normalizeNigerianMsisdn, renderPrintableBadgeSvg } from '@convocationos/adapters';
import {
  AuditLedgerService,
  ConvocationAuthGuard,
  CryptoService,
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
    throw new BadRequestException({
      message: 'Validation failed',
      issues: res.error?.issues ?? []
    });
  }
  return res.data;
}

function generateShortBadgeCode(prefix: string): string {
  return `${prefix}-${randomBytes(3).toString('hex').toUpperCase()}`;
}

@Controller('api/v1/public/portal')
export class PublicPortalController {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(CryptoService) private readonly crypto: CryptoService,
    @Inject(AuditLedgerService) private readonly audit: AuditLedgerService,
    @Inject(RateLimiterService) private readonly rateLimiter: RateLimiterService
  ) {}

  private async resolveOpenEvent(orgSlug: string, eventSlug: string) {
    const row = await this.database.db.withPreAuthQuery(async (client) => {
      const res = await client.query<{
        tenant_id: string;
        org_name: string;
        org_slug: string;
        portal_tagline: string;
        primary_color_hex: string;
        wrapped_dek: string;
        event_id: string;
        event_name: string;
        event_slug: string;
        theme: string | null;
        start_date: string;
        end_date: string;
        expected_attendance: number;
        badge_public_key_spki: string;
        badge_private_key_ciphertext: string;
      }>('SELECT * FROM lookup_public_portal_event($1, $2)', [orgSlug, eventSlug]);
      return res.rows[0];
    });
    if (!row) {
      throw new NotFoundException('Public registration portal is closed or does not exist');
    }
    return row;
  }

  @Get(':orgSlug/:eventSlug')
  async getPortalInfo(
    @Param('orgSlug') orgSlug: string,
    @Param('eventSlug') eventSlug: string
  ) {
    const info = await this.resolveOpenEvent(orgSlug, eventSlug);
    return {
      organisationName: info.org_name,
      organisationSlug: info.org_slug,
      portalTagline: info.portal_tagline,
      primaryColorHex: info.primary_color_hex,
      event: {
        id: info.event_id,
        name: info.event_name,
        slug: info.event_slug,
        theme: info.theme,
        startDate: info.start_date,
        endDate: info.end_date,
        expectedAttendance: info.expected_attendance
      }
    };
  }

  @Get('events')
  async listOpenEvents(@Req() req: AuthenticatedRequest) {
    const ip = req.ip ?? req.socket?.remoteAddress ?? 'local';
    this.rateLimiter.enforce(`portal-list:${ip}`, 60, 60_000);
    const rows = await this.database.db.withPreAuthQuery(async (client) => {
      const res = await client.query<{
        org_name: string;
        org_slug: string;
        portal_tagline: string;
        primary_color_hex: string;
        event_name: string;
        event_slug: string;
        theme: string | null;
        start_date: string;
        end_date: string;
        expected_attendance: number;
      }>('SELECT * FROM list_public_portal_events()');
      return res.rows;
    });
    return rows.map((r) => ({
      organisationName: r.org_name,
      organisationSlug: r.org_slug,
      portalTagline: r.portal_tagline,
      primaryColorHex: r.primary_color_hex,
      event: {
        name: r.event_name,
        slug: r.event_slug,
        theme: r.theme,
        startDate: r.start_date,
        endDate: r.end_date,
        expectedAttendance: r.expected_attendance
      }
    }));
  }

  @Post(':orgSlug/:eventSlug/register')
  async registerIndividual(
    @Param('orgSlug') orgSlug: string,
    @Param('eventSlug') eventSlug: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const ip = req.ip ?? req.socket?.remoteAddress ?? 'local';
    this.rateLimiter.enforce(`portal-reg:${ip}`, 30, 60_000);
    const input = parseBody(RegisterDelegateItemSchema, rawBody);
    const portal = await this.resolveOpenEvent(orgSlug, eventSlug);
    const dek = this.crypto.unwrapDek(portal.wrapped_dek, portal.tenant_id);
    const privKey = this.crypto.unwrapRootSecret(
      portal.badge_private_key_ciphertext,
      `event-ed25519:${portal.event_id}`
    );

    return this.database.db.withPublicPortalContext(
      { tenantId: portal.tenant_id, eventId: portal.event_id },
      async (client) => {
        const created = await this.insertDelegateWithBadge(client, {
          tenantId: portal.tenant_id,
          eventId: portal.event_id,
          endDate: portal.end_date,
          dek,
          privKey,
          item: input,
          channel: 'PUBLIC_PORTAL',
          groupBatchRef: null
        });

        await this.audit.append(client, {
          tenantId: portal.tenant_id,
          actorUserId: null,
          departmentCode: 'REGISTRATION',
          action: 'PUBLIC_PORTAL_DELEGATE_REGISTERED',
          targetType: 'delegate',
          targetId: created.delegateId,
          metadata: { badgeCode: created.badgeCode, category: input.category }
        });

        return created;
      }
    );
  }

  @Post(':orgSlug/:eventSlug/register-group')
  async registerBranchGroup(
    @Param('orgSlug') orgSlug: string,
    @Param('eventSlug') eventSlug: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const ip = req.ip ?? req.socket?.remoteAddress ?? 'local';
    this.rateLimiter.enforce(`portal-group:${ip}`, 15, 60_000);
    const input = parseBody(GroupRegistrationSchema, rawBody);
    const portal = await this.resolveOpenEvent(orgSlug, eventSlug);
    const dek = this.crypto.unwrapDek(portal.wrapped_dek, portal.tenant_id);
    const privKey = this.crypto.unwrapRootSecret(
      portal.badge_private_key_ciphertext,
      `event-ed25519:${portal.event_id}`
    );
    const batchRef = `GRP-${randomBytes(4).toString('hex').toUpperCase()}`;

    return this.database.db.withPublicPortalContext(
      { tenantId: portal.tenant_id, eventId: portal.event_id },
      async (client) => {
        const issued = [];
        for (const item of input.delegates) {
          const created = await this.insertDelegateWithBadge(client, {
            tenantId: portal.tenant_id,
            eventId: portal.event_id,
            endDate: portal.end_date,
            dek,
            privKey,
            item: { ...item, branchOrChurch: input.branchOrChurch },
            channel: 'PUBLIC_GROUP_PORTAL',
            groupBatchRef: batchRef
          });
          issued.push(created);
        }

        await this.audit.append(client, {
          tenantId: portal.tenant_id,
          actorUserId: null,
          departmentCode: 'REGISTRATION',
          action: 'PUBLIC_PORTAL_GROUP_REGISTERED',
          targetType: 'group_batch',
          targetId: batchRef,
          metadata: {
            branchOrChurch: input.branchOrChurch,
            count: issued.length
          }
        });

        return {
          groupBatchRef: batchRef,
          branchOrChurch: input.branchOrChurch,
          registeredCount: issued.length,
          delegates: issued
        };
      }
    );
  }

  async insertDelegateWithBadge(
    client: pg.PoolClient,
    params: {
      tenantId: string;
      eventId: string;
      endDate: string;
      dek: Buffer;
      privKey: string;
      item: ReturnType<typeof RegisterDelegateItemSchema.parse>;
      channel: string;
      groupBatchRef: string | null;
    }
  ) {
    const delegateId = randomUUID();
    const badgeId = randomUUID();
    const prefix = params.item.category === 'VIP' || params.item.category === 'SPECIAL_GUEST' ? 'VIP' : 'DEL';
    const badgeCode = generateShortBadgeCode(prefix);

    // Security control: VIP & Special Guest passes require Protocol Step-Up MFA approval
    const accreditationStatus =
      params.item.category === 'VIP' || params.item.category === 'SPECIAL_GUEST'
        ? 'PENDING_PROTOCOL_REVIEW'
        : 'APPROVED';

    const phoneCipher = this.crypto.encryptField(params.item.phone, params.dek, {
      tenantId: params.tenantId,
      departmentCode: 'REGISTRATION',
      table: 'delegates',
      column: 'phone_ciphertext'
    });

    // Keyed, tenant-scoped blind index so WhatsApp inbound can match this
    // delegate by phone without ever storing/querying the plaintext number.
    const phoneBlindIndex = computePhoneBlindIndex(
      normalizeNigerianMsisdn(params.item.phone),
      params.dek
    );

    await client.query(
      `INSERT INTO delegates (
        id, tenant_id, event_id, badge_code, full_name, phone_ciphertext, email, gender,
        branch_or_church, category, accreditation_status, requires_accommodation,
        special_needs_note, registration_channel, group_batch_ref, phone_blind_index,
        preferred_language
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
      [
        delegateId,
        params.tenantId,
        params.eventId,
        badgeCode,
        params.item.fullName,
        phoneCipher,
        params.item.email ?? null,
        params.item.gender,
        params.item.branchOrChurch,
        params.item.category,
        accreditationStatus,
        params.item.requiresAccommodation,
        params.item.specialNeedsNote ?? null,
        params.channel,
        params.groupBatchRef,
        phoneBlindIndex,
        params.item.preferredLanguage
      ]
    );

    const nowSec = Math.floor(Date.now() / 1000);
    const endUnix = Math.floor(new Date(`${params.endDate}T23:59:59.000Z`).getTime() / 1000) + 86400 * 3;
    const claims: QrBadgeClaims = {
      v: 1,
      tid: params.tenantId,
      eid: params.eventId,
      bid: badgeId,
      sub: delegateId,
      cat: params.item.category,
      name: params.item.fullName,
      grp: params.item.branchOrChurch,
      iat: nowSec,
      exp: Math.max(nowSec + 86400 * 7, endUnix)
    };
    const qrToken = signQrBadgeToken(claims, params.privKey);

    await client.query(
      `INSERT INTO badges (
        id, tenant_id, event_id, subject_type, subject_id, badge_code,
        category, holder_name, group_label, qr_token, is_revoked
      ) VALUES ($1, $2, $3, 'DELEGATE', $4, $5, $6, $7, $8, $9, false)`,
      [
        badgeId,
        params.tenantId,
        params.eventId,
        delegateId,
        badgeCode,
        params.item.category,
        params.item.fullName,
        params.item.branchOrChurch,
        qrToken
      ]
    );

    if (params.item.requiresAccommodation) {
      await client.query(
        `INSERT INTO accommodation_requests (
          tenant_id, event_id, delegate_id, priority_tier, requested_nights, accessibility_requirement
        ) VALUES ($1, $2, $3, $4, 4, $5)`,
        [
          params.tenantId,
          params.eventId,
          delegateId,
          params.item.category === 'VIP' ? 'VIP_GUEST' : 'STANDARD',
          params.item.specialNeedsNote ?? null
        ]
      );
    }

    return {
      delegateId,
      badgeId,
      badgeCode,
      fullName: params.item.fullName,
      branchOrChurch: params.item.branchOrChurch,
      category: params.item.category,
      accreditationStatus,
      qrToken
    };
  }
}

@UseGuards(ConvocationAuthGuard)
@Controller('api/v1')
export class OperationsController {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(CryptoService) private readonly crypto: CryptoService,
    @Inject(AuditLedgerService) private readonly audit: AuditLedgerService,
    @Inject(PublicPortalController) private readonly portalHelper: PublicPortalController
  ) {}

  private async loadTenantDekAndEventKeys(
    client: pg.PoolClient,
    tenantId: string,
    eventId: string
  ) {
    const orgRes = await client.query<{
      name: string;
      primary_color_hex: string;
      wrapped_dek: string;
    }>('SELECT name, primary_color_hex, wrapped_dek FROM organisations WHERE id = $1', [tenantId]);
    const org = orgRes.rows[0];
    if (!org) {
      throw new NotFoundException('Organisation not found');
    }
    const evRes = await client.query<{
      id: string;
      name: string;
      end_date: string;
      badge_public_key_spki: string;
      badge_private_key_ciphertext: string;
    }>(
      `SELECT id, name, end_date::text, badge_public_key_spki, badge_private_key_ciphertext
       FROM events WHERE id = $1 AND tenant_id = $2`,
      [eventId, tenantId]
    );
    const ev = evRes.rows[0];
    if (!ev) {
      throw new NotFoundException('Event not found');
    }
    const dek = this.crypto.unwrapDek(org.wrapped_dek, tenantId);
    const privKey = this.crypto.unwrapRootSecret(
      ev.badge_private_key_ciphertext,
      `event-ed25519:${ev.id}`
    );
    return { org, ev, dek, privKey };
  }

  private async assertEventExists(
    client: pg.PoolClient,
    tenantId: string,
    eventId: string
  ): Promise<void> {
    const r = await client.query('SELECT 1 FROM events WHERE id = $1 AND tenant_id = $2', [
      eventId,
      tenantId
    ]);
    if (r.rowCount === 0) {
      throw new NotFoundException('Event not found');
    }
  }

  private async isVenueLinkedToEvent(
    client: pg.PoolClient,
    tenantId: string,
    eventId: string,
    venueId: string
  ): Promise<boolean> {
    const r = await client.query(
      'SELECT 1 FROM event_venues WHERE tenant_id = $1 AND event_id = $2 AND venue_id = $3',
      [tenantId, eventId, venueId]
    );
    return (r.rowCount ?? 0) > 0;
  }

  private async verifyBadgeAuthorizedInDb(
    client: pg.PoolClient,
    tenantId: string,
    eventId: string,
    badgeId: string
  ): Promise<
    | { ok: true; badgeId: string }
    | { ok: false; code: 'REVOKED_OR_MISSING' | 'UNAPPROVED_ACCREDITATION'; message: string }
  > {
    const badgeRes = await client.query<{
      id: string;
      is_revoked: boolean;
      subject_type: string;
      subject_id: string;
    }>(
      `SELECT id, is_revoked, subject_type, subject_id
       FROM badges WHERE id = $1 AND event_id = $2 AND tenant_id = $3`,
      [badgeId, eventId, tenantId]
    );
    const badge = badgeRes.rows[0];
    if (!badge || badge.is_revoked) {
      return {
        ok: false,
        code: 'REVOKED_OR_MISSING',
        message: 'Badge has been revoked or does not exist'
      };
    }
    if (badge.subject_type === 'DELEGATE') {
      const delRes = await client.query<{ accreditation_status: string }>(
        'SELECT accreditation_status FROM delegates WHERE id = $1 AND event_id = $2 AND tenant_id = $3',
        [badge.subject_id, eventId, tenantId]
      );
      if (delRes.rows[0]?.accreditation_status !== 'APPROVED') {
        return {
          ok: false,
          code: 'UNAPPROVED_ACCREDITATION',
          message: 'VIP/Delegate accreditation is pending Protocol approval or revoked'
        };
      }
    } else if (badge.subject_type === 'VOLUNTEER') {
      const volRes = await client.query<{ verification_status: string }>(
        'SELECT verification_status FROM standing_volunteers WHERE id = $1 AND tenant_id = $2',
        [badge.subject_id, tenantId]
      );
      if (volRes.rows[0]?.verification_status !== 'VERIFIED') {
        return {
          ok: false,
          code: 'REVOKED_OR_MISSING',
          message: 'Volunteer verification is suspended or inactive'
        };
      }
    }
    return { ok: true, badgeId: badge.id };
  }

  // ==========================================================================
  // Pillar 1: Delegates, VIP Accreditation, Printable SVG Badges & Attendance
  // ==========================================================================

  @RequirePermission('delegate:manage')
  @Post('events/:eventId/delegates')
  async registerDelegateWorkspace(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(RegisterDelegateItemSchema, rawBody);
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const { ev, dek, privKey } = await this.loadTenantDekAndEventKeys(client, p.tenantId, eventId);
      const created = await this.portalHelper.insertDelegateWithBadge(client, {
        tenantId: p.tenantId,
        eventId: ev.id,
        endDate: ev.end_date,
        dek,
        privKey,
        item: input,
        channel: 'WORKSPACE',
        groupBatchRef: null
      });

      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        departmentCode: 'REGISTRATION',
        action: 'DELEGATE_REGISTERED',
        targetType: 'delegate',
        targetId: created.delegateId,
        metadata: { badgeCode: created.badgeCode, category: input.category }
      });
      return created;
    });
  }

  @RequirePermission('delegate:manage')
  @Post('events/:eventId/delegates/group')
  async registerGroupWorkspace(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(GroupRegistrationSchema, rawBody);
    const batchRef = `GRP-${randomBytes(4).toString('hex').toUpperCase()}`;
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const { ev, dek, privKey } = await this.loadTenantDekAndEventKeys(client, p.tenantId, eventId);
      const delegates = [];
      for (const item of input.delegates) {
        const created = await this.portalHelper.insertDelegateWithBadge(client, {
          tenantId: p.tenantId,
          eventId: ev.id,
          endDate: ev.end_date,
          dek,
          privKey,
          item: { ...item, branchOrChurch: input.branchOrChurch },
          channel: 'WORKSPACE_GROUP',
          groupBatchRef: batchRef
        });
        delegates.push(created);
      }

      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        departmentCode: 'REGISTRATION',
        action: 'GROUP_DELEGATES_REGISTERED',
        targetType: 'group_batch',
        targetId: batchRef,
        metadata: { branchOrChurch: input.branchOrChurch, count: delegates.length }
      });
      return { groupBatchRef: batchRef, count: delegates.length, delegates };
    });
  }

  @Get('events/:eventId/delegates')
  async listDelegates(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const canSeePhone =
      p.permissions.has('delegate:manage') || p.permissions.has('logistics:manage');
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertEventExists(client, p.tenantId, eventId);
      const orgRes = await client.query<{ wrapped_dek: string }>(
        'SELECT wrapped_dek FROM organisations WHERE id = $1',
        [p.tenantId]
      );
      const dek = this.crypto.unwrapDek(orgRes.rows[0]!.wrapped_dek, p.tenantId);

      const res = await client.query<{
        id: string;
        badge_code: string;
        full_name: string;
        phone_ciphertext: string;
        email: string | null;
        gender: string;
        branch_or_church: string;
        category: string;
        accreditation_status: string;
        requires_accommodation: boolean;
        special_needs_note: string | null;
        registration_channel: string;
        group_batch_ref: string | null;
        badge_id: string | null;
        qr_token: string | null;
        is_revoked: boolean | null;
      }>(
        `SELECT d.id, d.badge_code, d.full_name, d.phone_ciphertext, d.email, d.gender,
                d.branch_or_church, d.category, d.accreditation_status, d.requires_accommodation,
                d.special_needs_note, d.registration_channel, d.group_batch_ref,
                b.id AS badge_id, b.qr_token, b.is_revoked
         FROM delegates d
         LEFT JOIN badges b ON b.subject_id = d.id AND b.event_id = d.event_id AND b.subject_type = 'DELEGATE'
         WHERE d.tenant_id = $1 AND d.event_id = $2
         ORDER BY d.created_at DESC`,
        [p.tenantId, eventId]
      );

      return res.rows.map((d) => ({
        id: d.id,
        badgeId: d.badge_id,
        badgeCode: d.badge_code,
        fullName: d.full_name,
        phone: canSeePhone
          ? this.crypto.decryptField(d.phone_ciphertext, dek, {
              tenantId: p.tenantId,
              departmentCode: 'REGISTRATION',
              table: 'delegates',
              column: 'phone_ciphertext'
            })
          : 'REDACTED',
        email: d.email,
        gender: d.gender,
        branchOrChurch: d.branch_or_church,
        category: d.category,
        accreditationStatus: d.accreditation_status,
        requiresAccommodation: d.requires_accommodation,
        specialNeedsNote: d.special_needs_note,
        registrationChannel: d.registration_channel,
        groupBatchRef: d.group_batch_ref,
        qrToken: canSeePhone ? d.qr_token : null,
        isRevoked: Boolean(d.is_revoked)
      }));
    });
  }

  @RequirePermission('protocol:vip_accredit')
  @Post('events/:eventId/delegates/:delegateId/vip-accredit')
  async accreditVip(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Param('delegateId', ParseUUIDPipe) delegateId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(AccreditVipDelegateSchema, rawBody);
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const { dek } = await this.loadTenantDekAndEventKeys(client, p.tenantId, eventId);
      const delRes = await client.query<{ id: string; badge_code: string }>(
        `UPDATE delegates
         SET accreditation_status = $1
         WHERE id = $2 AND event_id = $3 AND tenant_id = $4
         RETURNING id, badge_code`,
        [input.accreditationStatus, delegateId, eventId, p.tenantId]
      );
      if (delRes.rowCount === 0) {
        throw new NotFoundException('Delegate not found');
      }

      if (input.accreditationStatus === 'REVOKED') {
        await client.query(
          `UPDATE badges
           SET is_revoked = true, revoked_reason = 'PROTOCOL_REVOCATION', revoked_at = now()
           WHERE subject_id = $1 AND event_id = $2 AND tenant_id = $3`,
          [delegateId, eventId, p.tenantId]
        );
      } else {
        await client.query(
          `UPDATE badges
           SET is_revoked = false, revoked_reason = NULL, revoked_at = NULL
           WHERE subject_id = $1 AND event_id = $2 AND tenant_id = $3`,
          [delegateId, eventId, p.tenantId]
        );
      }

      if (input.protocolConfidentialNote && p.departments.includes('PROTOCOL')) {
        const noteCipher = this.crypto.encryptField(input.protocolConfidentialNote, dek, {
          tenantId: p.tenantId,
          departmentCode: 'PROTOCOL',
          table: 'protocol_confidential_notes',
          column: 'security_itinerary_ciphertext'
        });
        await client.query(
          `INSERT INTO protocol_confidential_notes (
            tenant_id, event_id, delegate_id, clearance_level, security_itinerary_ciphertext, recorded_by_user_id
          ) VALUES ($1, $2, $3, $4, $5, $6)
          ON CONFLICT (event_id, delegate_id) DO UPDATE
          SET clearance_level = EXCLUDED.clearance_level,
              security_itinerary_ciphertext = EXCLUDED.security_itinerary_ciphertext,
              recorded_by_user_id = EXCLUDED.recorded_by_user_id`,
          [
            p.tenantId,
            eventId,
            delegateId,
            input.protocolClearanceLevel,
            noteCipher,
            p.userId
          ]
        );
      }

      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        departmentCode: 'PROTOCOL',
        action: 'VIP_PROTOCOL_ACCREDITATION_UPDATED',
        targetType: 'delegate',
        targetId: delegateId,
        metadata: {
          accreditationStatus: input.accreditationStatus,
          clearanceLevel: input.protocolClearanceLevel
        }
      });

      return {
        delegateId,
        accreditationStatus: input.accreditationStatus,
        protocolClearanceLevel: input.protocolClearanceLevel
      };
    });
  }

  @Get('events/:eventId/delegates/:delegateId/protocol-notes')
  async getProtocolNotes(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Param('delegateId', ParseUUIDPipe) delegateId: string,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    if (!p.departments.includes('PROTOCOL')) {
      throw new ForbiddenException(
        'Confidential Protocol security & itinerary notes are strictly isolated to PROTOCOL department staff'
      );
    }
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const { dek } = await this.loadTenantDekAndEventKeys(client, p.tenantId, eventId);
      const res = await client.query<{
        id: string;
        clearance_level: string;
        security_itinerary_ciphertext: string;
        created_at: string;
      }>(
        `SELECT id, clearance_level, security_itinerary_ciphertext, created_at
         FROM protocol_confidential_notes
         WHERE tenant_id = $1 AND event_id = $2 AND delegate_id = $3`,
        [p.tenantId, eventId, delegateId]
      );
      const row = res.rows[0];
      if (!row) {
        return null;
      }
      return {
        id: row.id,
        clearanceLevel: row.clearance_level,
        securityItineraryNote: this.crypto.decryptField(
          row.security_itinerary_ciphertext,
          dek,
          {
            tenantId: p.tenantId,
            departmentCode: 'PROTOCOL',
            table: 'protocol_confidential_notes',
            column: 'security_itinerary_ciphertext'
          }
        ),
        createdAt: row.created_at
      };
    });
  }

  @RequirePermission('delegate:manage')
  @Get('events/:eventId/badges/:badgeId/svg')
  async getPrintableBadgeSvg(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Param('badgeId', ParseUUIDPipe) badgeId: string,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const { org, ev } = await this.loadTenantDekAndEventKeys(client, p.tenantId, eventId);
      const bRes = await client.query<{
        id: string;
        badge_code: string;
        category: BadgeCategory;
        holder_name: string;
        group_label: string;
        qr_token: string;
        is_revoked: boolean;
      }>(
        `SELECT id, badge_code, category, holder_name, group_label, qr_token, is_revoked
         FROM badges WHERE id = $1 AND event_id = $2 AND tenant_id = $3`,
        [badgeId, eventId, p.tenantId]
      );
      const badge = bRes.rows[0];
      if (!badge) {
        throw new NotFoundException('Badge not found');
      }
      const badgeAuth = await this.verifyBadgeAuthorizedInDb(client, p.tenantId, eventId, badge.id);
      if (!badgeAuth.ok) {
        throw new ForbiddenException(badgeAuth.message);
      }
      return {
        badgeId: badge.id,
        badgeCode: badge.badge_code,
        svg: renderPrintableBadgeSvg({
          organisationName: org.name,
          primaryColorHex: org.primary_color_hex,
          eventName: ev.name,
          badgeCode: badge.badge_code,
          holderName: badge.holder_name,
          groupOrBranch: badge.group_label,
          category: badge.category,
          qrToken: badge.qr_token
        })
      };
    });
  }

  @RequirePermission('attendance:checkin')
  @Post('events/:eventId/attendance/checkin')
  async recordOnlineCheckin(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(RecordAttendanceCheckinSchema, rawBody);
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const { ev } = await this.loadTenantDekAndEventKeys(client, p.tenantId, eventId);
      const sessRes = await client.query(
        'SELECT 1 FROM event_sessions WHERE id = $1 AND event_id = $2 AND tenant_id = $3',
        [input.sessionId, eventId, p.tenantId]
      );
      if (sessRes.rowCount === 0) {
        throw new BadRequestException('Session does not belong to this convention event');
      }
      if (!(await this.isVenueLinkedToEvent(client, p.tenantId, eventId, input.venueId))) {
        throw new BadRequestException('Venue is not linked to this convention event');
      }

      const verified = verifyQrBadgeToken<QrBadgeClaims>(
        input.qrToken,
        ev.badge_public_key_spki
      );
      if (!verified.valid) {
        throw new ForbiddenException(`QR badge verification failed: ${verified.reason}`);
      }
      const claims = parseBody(QrBadgeClaimsSchema, verified.claims);
      if (claims.tid !== p.tenantId || claims.eid !== eventId) {
        throw new ForbiddenException('QR badge belongs to a different convention or organisation');
      }

      const badgeAuth = await this.verifyBadgeAuthorizedInDb(
        client,
        p.tenantId,
        eventId,
        claims.bid
      );
      if (!badgeAuth.ok) {
        throw new ForbiddenException(badgeAuth.message);
      }

      const insRes = await client.query<{ id: string; checked_in_at: string }>(
        `INSERT INTO attendance_checkins (
          tenant_id, event_id, session_id, venue_id, badge_id, subject_id,
          subject_category, gate_label, source_mode, checked_in_by_user_id
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'ONLINE', $9)
        ON CONFLICT (session_id, badge_id) DO NOTHING
        RETURNING id, checked_in_at`,
        [
          p.tenantId,
          eventId,
          input.sessionId,
          input.venueId,
          badgeAuth.badgeId,
          claims.sub,
          claims.cat,
          input.gateLabel,
          p.userId
        ]
      );

      if (insRes.rowCount === 0) {
        return {
          status: 'ALREADY_CHECKED_IN',
          holderName: claims.name,
          category: claims.cat,
          groupOrBranch: claims.grp
        };
      }

      return {
        status: 'CHECKED_IN',
        checkinId: insRes.rows[0]!.id,
        checkedInAt: insRes.rows[0]!.checked_in_at,
        holderName: claims.name,
        category: claims.cat,
        groupOrBranch: claims.grp
      };
    });
  }

  @Get('events/:eventId/attendance')
  async getAttendanceSummary(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertEventExists(client, p.tenantId, eventId);
      const bySession = await client.query<{
        session_id: string;
        title: string;
        day_number: number;
        period: string;
        venue_name: string;
        checkin_count: string;
      }>(
        `SELECT s.id AS session_id, s.title, s.day_number, s.period, v.name AS venue_name,
                COUNT(a.id)::text AS checkin_count
         FROM event_sessions s
         JOIN venues v ON v.id = s.venue_id
         LEFT JOIN attendance_checkins a ON a.session_id = s.id AND a.tenant_id = s.tenant_id
         WHERE s.tenant_id = $1 AND s.event_id = $2
         GROUP BY s.id, s.title, s.day_number, s.period, v.name
         ORDER BY s.day_number ASC, s.starts_at ASC`,
        [p.tenantId, eventId]
      );

      const recent = await client.query<{
        id: string;
        holder_name: string;
        badge_code: string;
        subject_category: string;
        gate_label: string;
        source_mode: string;
        checked_in_at: string;
      }>(
        `SELECT a.id, b.holder_name, b.badge_code, a.subject_category,
                a.gate_label, a.source_mode, a.checked_in_at
         FROM attendance_checkins a
         JOIN badges b ON b.id = a.badge_id
         WHERE a.tenant_id = $1 AND a.event_id = $2
         ORDER BY a.checked_in_at DESC
         LIMIT 50`,
        [p.tenantId, eventId]
      );

      return {
        bySession: bySession.rows.map((r) => ({
          sessionId: r.session_id,
          title: r.title,
          dayNumber: r.day_number,
          period: r.period,
          venueName: r.venue_name,
          checkinCount: Number(r.checkin_count)
        })),
        recentCheckins: recent.rows.map((r) => ({
          id: r.id,
          holderName: r.holder_name,
          badgeCode: r.badge_code,
          category: r.subject_category,
          gateLabel: r.gate_label,
          sourceMode: r.source_mode,
          checkedInAt: r.checked_in_at
        }))
      };
    });
  }

  // ==========================================================================
  // Offline-First Manifest & Idempotent Batch Synchronisation Engine
  // ==========================================================================

  @Get('events/:eventId/offline/manifest')
  async getOfflineFieldManifest(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const { ev } = await this.loadTenantDekAndEventKeys(client, p.tenantId, eventId);

      const revokedRes = await client.query<{ id: string }>(
        `SELECT id FROM badges
         WHERE tenant_id = $1 AND event_id = $2 AND is_revoked = true`,
        [p.tenantId, eventId]
      );
      const unapprovedRes = await client.query<{ badge_id: string }>(
        `SELECT b.id AS badge_id
         FROM badges b
         JOIN delegates d ON d.id = b.subject_id
         WHERE b.tenant_id = $1 AND b.event_id = $2 AND d.accreditation_status <> 'APPROVED'`,
        [p.tenantId, eventId]
      );
      const sessionsRes = await client.query<{
        id: string;
        title: string;
        day_number: number;
        period: string;
        venue_id: string;
      }>(
        `SELECT id, title, day_number, period, venue_id
         FROM event_sessions WHERE tenant_id = $1 AND event_id = $2
         ORDER BY day_number ASC, starts_at ASC`,
        [p.tenantId, eventId]
      );
      const venuesRes = await client.query<{ id: string; name: string; code: string; category: string }>(
        `SELECT v.id, v.name, v.code, v.category
         FROM venues v
         JOIN event_venues ev ON ev.venue_id = v.id
         WHERE ev.tenant_id = $1 AND ev.event_id = $2`,
        [p.tenantId, eventId]
      );
      const welfareItemsRes = await client.query<{
        id: string;
        sku_code: string;
        item_name: string;
        remaining_quantity: number;
      }>(
        `SELECT id, sku_code, item_name, remaining_quantity
         FROM welfare_inventory_items WHERE tenant_id = $1 AND event_id = $2`,
        [p.tenantId, eventId]
      );

      return {
        eventId: ev.id,
        eventName: ev.name,
        badgePublicKeySpkiBase64: ev.badge_public_key_spki,
        blockedBadgeIds: Array.from(
          new Set([
            ...revokedRes.rows.map((r) => r.id),
            ...unapprovedRes.rows.map((r) => r.badge_id)
          ])
        ),
        sessions: sessionsRes.rows.map((s) => ({
          id: s.id,
          title: s.title,
          dayNumber: s.day_number,
          period: s.period,
          venueId: s.venue_id
        })),
        venues: venuesRes.rows,
        welfareInventory: welfareItemsRes.rows.map((w) => ({
          id: w.id,
          skuCode: w.sku_code,
          itemName: w.item_name,
          remainingQuantity: w.remaining_quantity
        })),
        manifestGeneratedAt: new Date().toISOString()
      };
    });
  }

  @Post('events/:eventId/offline/sync')
  async syncOfflineBatch(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const batch = parseBody(OfflineSyncBatchSchema, rawBody);

    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const { ev } = await this.loadTenantDekAndEventKeys(client, p.tenantId, eventId);
      const receipts: OfflineSyncMutationReceipt[] = [];
      const serverNowMs = Date.now();
      const serverNowSec = Math.floor(serverNowMs / 1000);

      for (const m of batch.mutations) {
        const existingReceipt = await client.query<{
          outcome: OfflineSyncMutationReceipt['outcome'];
          detail: string;
          server_processed_at: string;
        }>(
          `SELECT outcome, detail, server_processed_at
           FROM offline_sync_receipts
           WHERE tenant_id = $1 AND client_mutation_id = $2`,
          [p.tenantId, m.clientMutationId]
        );
        if ((existingReceipt.rowCount ?? 0) > 0) {
          const prev = existingReceipt.rows[0]!;
          receipts.push({
            clientMutationId: m.clientMutationId,
            mutationType: m.mutationType,
            outcome: 'IDEMPOTENT_REPLAY',
            detail: `Previously processed (${prev.outcome}): ${prev.detail}`,
            serverProcessedAt: prev.server_processed_at
          });
          continue;
        }

        let outcome: OfflineSyncMutationReceipt['outcome'] = 'APPLIED';
        let detail = 'Applied cleanly';
        const clientRecordedMs = new Date(m.clientRecordedAt).getTime();

        if (clientRecordedMs > serverNowMs + 5 * 60_000) {
          outcome = 'REJECTED_STOCK_OR_RULE';
          detail = 'Client timestamp exceeds maximum allowed future clock skew (5 minutes)';
        } else if (m.mutationType === 'ATTENDANCE_CHECKIN' && !p.permissions.has('attendance:checkin')) {
          outcome = 'REJECTED_PERMISSION';
          detail = 'Missing attendance:checkin permission for offline sync';
        } else if (m.mutationType === 'ATTENDANCE_CHECKIN') {
          const sessCheck = await client.query(
            'SELECT 1 FROM event_sessions WHERE id = $1 AND event_id = $2 AND tenant_id = $3',
            [m.sessionId, eventId, p.tenantId]
          );
          const venueOk = await this.isVenueLinkedToEvent(client, p.tenantId, eventId, m.venueId);
          if (sessCheck.rowCount === 0 || !venueOk) {
            outcome = 'REJECTED_STOCK_OR_RULE';
            detail = 'Session or venue does not belong to this convention event';
          } else {
            const verifyAtSec = Math.max(serverNowSec, Math.floor(clientRecordedMs / 1000));
            const v = verifyQrBadgeToken<QrBadgeClaims>(
              m.qrToken,
              ev.badge_public_key_spki,
              verifyAtSec
            );
            const parsedClaims = v.valid ? QrBadgeClaimsSchema.safeParse(v.claims) : null;
            if (
              !v.valid ||
              !parsedClaims?.success ||
              parsedClaims.data.tid !== p.tenantId ||
              parsedClaims.data.eid !== eventId
            ) {
              outcome = 'REJECTED_INVALID_BADGE';
              detail = !v.valid ? v.reason : 'CROSS_EVENT_OR_MALFORMED_BADGE';
            } else {
              const claims = parsedClaims.data;
              const badgeAuth = await this.verifyBadgeAuthorizedInDb(
                client,
                p.tenantId,
                eventId,
                claims.bid
              );
              if (!badgeAuth.ok) {
                outcome = 'REJECTED_REVOKED_BADGE';
                detail = badgeAuth.message;
              } else {
                const ins = await client.query(
                  `INSERT INTO attendance_checkins (
                    tenant_id, event_id, session_id, venue_id, badge_id, subject_id,
                    subject_category, gate_label, source_mode, checked_in_by_user_id, checked_in_at
                  ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'OFFLINE_SYNC', $9, $10::timestamptz)
                  ON CONFLICT (session_id, badge_id) DO NOTHING`,
                  [
                    p.tenantId,
                    eventId,
                    m.sessionId,
                    m.venueId,
                    badgeAuth.badgeId,
                    claims.sub,
                    claims.cat,
                    m.gateLabel,
                    p.userId,
                    m.clientRecordedAt
                  ]
                );
                if (ins.rowCount === 0) {
                  outcome = 'CONFLICT_DUPLICATE';
                  detail = 'Delegate already checked in for this session at another gate';
                } else {
                  detail = `Checked in ${claims.name}`;
                }
              }
            }
          }
        } else if (
          m.mutationType === 'VOLUNTEER_SHIFT_CHECKIN' &&
          !p.permissions.has('volunteer:manage') &&
          !p.permissions.has('attendance:checkin')
        ) {
          outcome = 'REJECTED_PERMISSION';
          detail = 'Missing volunteer:manage or attendance:checkin permission for offline shift sync';
        } else if (m.mutationType === 'VOLUNTEER_SHIFT_CHECKIN') {
          const shiftOk = await client.query(
            'SELECT 1 FROM duty_shifts WHERE id = $1 AND event_id = $2 AND tenant_id = $3',
            [m.shiftId, eventId, p.tenantId]
          );
          const depOk = await client.query(
            'SELECT 1 FROM volunteer_deployments WHERE id = $1 AND event_id = $2 AND tenant_id = $3',
            [m.deploymentId, eventId, p.tenantId]
          );
          if (shiftOk.rowCount === 0 || depOk.rowCount === 0) {
            outcome = 'REJECTED_STOCK_OR_RULE';
            detail = 'Shift or volunteer deployment does not belong to this convention event';
          } else {
            const upd = await client.query(
              `INSERT INTO duty_shift_assignments (tenant_id, event_id, shift_id, deployment_id, attendance_status, checked_in_at)
               VALUES ($1, $2, $3, $4, 'CHECKED_IN', $5::timestamptz)
               ON CONFLICT (shift_id, deployment_id) DO UPDATE
               SET attendance_status = 'CHECKED_IN',
                   checked_in_at = COALESCE(duty_shift_assignments.checked_in_at, EXCLUDED.checked_in_at)`,
              [p.tenantId, eventId, m.shiftId, m.deploymentId, m.clientRecordedAt]
            );
            detail = `Shift attendance synced (${upd.rowCount ?? 0})`;
          }
        } else if (m.mutationType === 'WELFARE_DISTRIBUTION' && !p.permissions.has('welfare:operate')) {
          outcome = 'REJECTED_PERMISSION';
          detail = 'Missing welfare:operate permission for offline sync';
        } else if (m.mutationType === 'WELFARE_DISTRIBUTION') {
          const venueOk = await this.isVenueLinkedToEvent(client, p.tenantId, eventId, m.venueId);
          if (!venueOk) {
            outcome = 'REJECTED_STOCK_OR_RULE';
            detail = 'Distribution venue is not linked to this convention event';
          } else {
            const verifyAtSec = Math.max(serverNowSec, Math.floor(clientRecordedMs / 1000));
            const v = verifyQrBadgeToken<QrBadgeClaims>(
              m.qrToken,
              ev.badge_public_key_spki,
              verifyAtSec
            );
            const parsedClaims = v.valid ? QrBadgeClaimsSchema.safeParse(v.claims) : null;
            if (
              !v.valid ||
              !parsedClaims?.success ||
              parsedClaims.data.tid !== p.tenantId ||
              parsedClaims.data.eid !== eventId
            ) {
              outcome = 'REJECTED_INVALID_BADGE';
              detail = !v.valid ? v.reason : 'CROSS_EVENT_OR_MALFORMED_BADGE';
            } else {
              const claims = parsedClaims.data;
              const badgeAuth = await this.verifyBadgeAuthorizedInDb(
                client,
                p.tenantId,
                eventId,
                claims.bid
              );
              if (!badgeAuth.ok) {
                outcome = 'REJECTED_REVOKED_BADGE';
                detail = badgeAuth.message;
              } else {
                const dupDist = await client.query(
                  `SELECT 1 FROM welfare_distributions
                   WHERE tenant_id = $1 AND inventory_item_id = $2 AND badge_id = $3 AND distribution_window = $4`,
                  [p.tenantId, m.inventoryItemId, badgeAuth.badgeId, m.distributionWindow]
                );
                if ((dupDist.rowCount ?? 0) > 0) {
                  outcome = 'CONFLICT_DUPLICATE';
                  detail = `Anti-double-dip: already redeemed window ${m.distributionWindow}`;
                } else {
                  const stockRes = await client.query(
                    `UPDATE welfare_inventory_items
                     SET remaining_quantity = remaining_quantity - $1
                     WHERE id = $2 AND tenant_id = $3 AND event_id = $4 AND remaining_quantity >= $1`,
                    [m.quantity, m.inventoryItemId, p.tenantId, eventId]
                  );
                  if (stockRes.rowCount === 0) {
                    outcome = 'REJECTED_STOCK_OR_RULE';
                    detail = 'Insufficient remaining inventory stock or item not in event';
                  } else {
                    const distIns = await client.query(
                      `INSERT INTO welfare_distributions (
                        tenant_id, event_id, inventory_item_id, badge_id, subject_id,
                        distribution_window, quantity, venue_id, source_mode,
                        distributed_by_user_id, distributed_at
                      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'OFFLINE_SYNC', $9, $10::timestamptz)
                      ON CONFLICT (inventory_item_id, badge_id, distribution_window) DO NOTHING`,
                      [
                        p.tenantId,
                        eventId,
                        m.inventoryItemId,
                        badgeAuth.badgeId,
                        claims.sub,
                        m.distributionWindow,
                        m.quantity,
                        m.venueId,
                        p.userId,
                        m.clientRecordedAt
                      ]
                    );
                    if (distIns.rowCount === 0) {
                      // A concurrent redemption won the race after our dup-check and
                      // stock decrement; restore the units we optimistically removed.
                      await client.query(
                        `UPDATE welfare_inventory_items
                         SET remaining_quantity = remaining_quantity + $1
                         WHERE id = $2 AND tenant_id = $3 AND event_id = $4`,
                        [m.quantity, m.inventoryItemId, p.tenantId, eventId]
                      );
                      outcome = 'CONFLICT_DUPLICATE';
                      detail = `Anti-double-dip: concurrent redemption already recorded for window ${m.distributionWindow}`;
                    } else {
                      detail = `Distributed ${m.quantity} to ${claims.name}`;
                    }
                  }
                }
              }
            }
          }
        } else if (m.mutationType === 'FIELD_INCIDENT_LOG' && !p.permissions.has('command:operate')) {
          outcome = 'REJECTED_PERMISSION';
          detail = 'Missing command:operate permission for offline sync';
        } else if (m.mutationType === 'FIELD_INCIDENT_LOG') {
          if (!(await this.isVenueLinkedToEvent(client, p.tenantId, eventId, m.venueId))) {
            outcome = 'REJECTED_STOCK_OR_RULE';
            detail = 'Incident venue is not linked to this convention event';
          } else {
            const incId = randomUUID();
            await client.query(
              `INSERT INTO incidents (
                id, tenant_id, event_id, venue_id, category, severity, status,
                title, operational_summary, reported_by_user_id, created_at
              ) VALUES ($1, $2, $3, $4, $5, $6, 'OPEN', $7, $8, $9, $10::timestamptz)`,
              [
                incId,
                p.tenantId,
                eventId,
                m.venueId,
                m.category,
                m.severity,
                m.title,
                m.operationalSummary,
                p.userId,
                m.clientRecordedAt
              ]
            );
            detail = `Incident logged (${incId})`;
          }
        }

        const nowIso = new Date().toISOString();
        await client.query(
          `INSERT INTO offline_sync_receipts (
            tenant_id, event_id, client_mutation_id, mutation_type, device_label,
            outcome, detail, synced_by_user_id, client_recorded_at, server_processed_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz, $10::timestamptz)`,
          [
            p.tenantId,
            eventId,
            m.clientMutationId,
            m.mutationType,
            m.deviceLabel,
            outcome,
            detail,
            p.userId,
            m.clientRecordedAt,
            nowIso
          ]
        );

        receipts.push({
          clientMutationId: m.clientMutationId,
          mutationType: m.mutationType,
          outcome,
          detail,
          serverProcessedAt: nowIso
        });
      }

      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        action: 'OFFLINE_BATCH_SYNCHRONISED',
        targetType: 'event',
        targetId: eventId,
        metadata: {
          batchSize: batch.mutations.length,
          appliedCount: receipts.filter((r) => r.outcome === 'APPLIED').length,
          conflictCount: receipts.filter((r) => r.outcome === 'CONFLICT_DUPLICATE').length
        }
      });

      return { eventId, receipts };
    });
  }

  // ==========================================================================
  // Pillar 2: Volunteer & Workforce Management
  // ==========================================================================

  @RequirePermission('volunteer:manage')
  @Post('volunteers')
  async createStandingVolunteer(@Body() rawBody: unknown, @Req() req: AuthenticatedRequest) {
    const p = req.principal!;
    const input = parseBody(CreateStandingVolunteerSchema, rawBody);
    const volunteerId = randomUUID();
    const selfServiceToken = generateOpaqueToken(24);
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const orgRes = await client.query<{ wrapped_dek: string }>(
        'SELECT wrapped_dek FROM organisations WHERE id = $1',
        [p.tenantId]
      );
      const dek = this.crypto.unwrapDek(orgRes.rows[0]!.wrapped_dek, p.tenantId);

      const phoneCipher = this.crypto.encryptField(input.phone, dek, {
        tenantId: p.tenantId,
        departmentCode: 'VOLUNTEER_HR',
        table: 'standing_volunteers',
        column: 'phone_ciphertext'
      });
      const emergencyCipher = this.crypto.encryptField(
        JSON.stringify({
          name: input.emergencyContactName,
          phone: input.emergencyContactPhone,
          relation: input.emergencyContactRelation
        }),
        dek,
        {
          tenantId: p.tenantId,
          departmentCode: 'VOLUNTEER_HR',
          table: 'standing_volunteers',
          column: 'emergency_contact_ciphertext'
        }
      );

      await client.query(
        `INSERT INTO standing_volunteers (
          id, tenant_id, full_name, phone_ciphertext, email, home_branch_or_church,
          primary_skill, preferred_department, verification_status, emergency_contact_ciphertext,
          self_service_token
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PENDING', $9, $10)`,
        [
          volunteerId,
          p.tenantId,
          input.fullName,
          phoneCipher,
          input.email ?? null,
          input.homeBranchOrChurch,
          input.primarySkill,
          input.preferredDepartment,
          emergencyCipher,
          selfServiceToken
        ]
      );

      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        departmentCode: input.preferredDepartment,
        action: 'STANDING_VOLUNTEER_REGISTERED',
        targetType: 'standing_volunteer',
        targetId: volunteerId
      });

      return { id: volunteerId, verificationStatus: 'PENDING', selfServiceToken, ...input };
    });
  }

  @Get('volunteers')
  async listStandingVolunteers(@Req() req: AuthenticatedRequest) {
    const p = req.principal!;
    const canViewEmergencyContact =
      p.permissions.has('volunteer:manage') ||
      p.departments.includes('MEDICAL') ||
      p.departments.includes('SECURITY');
    const canManageVolunteers = p.permissions.has('volunteer:manage');

    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const orgRes = await client.query<{ wrapped_dek: string }>(
        'SELECT wrapped_dek FROM organisations WHERE id = $1',
        [p.tenantId]
      );
      const dek = this.crypto.unwrapDek(orgRes.rows[0]!.wrapped_dek, p.tenantId);

      const res = await client.query<{
        id: string;
        full_name: string;
        phone_ciphertext: string;
        email: string | null;
        home_branch_or_church: string;
        primary_skill: string;
        preferred_department: string;
        verification_status: string;
        verification_note: string | null;
        emergency_contact_ciphertext: string;
        safeguarding_status: string;
        safeguarding_reference: string | null;
        safeguarding_cleared_until: string | null;
        self_service_token: string | null;
      }>(
        `SELECT id, full_name, phone_ciphertext, email, home_branch_or_church,
                primary_skill, preferred_department, verification_status,
                verification_note, emergency_contact_ciphertext,
                safeguarding_status, safeguarding_reference,
                safeguarding_cleared_until::text AS safeguarding_cleared_until,
                self_service_token
         FROM standing_volunteers WHERE tenant_id = $1 ORDER BY created_at DESC`,
        [p.tenantId]
      );

      return res.rows.map((v) => ({
        id: v.id,
        fullName: v.full_name,
        phone: canViewEmergencyContact
          ? this.crypto.decryptField(v.phone_ciphertext, dek, {
              tenantId: p.tenantId,
              departmentCode: 'VOLUNTEER_HR',
              table: 'standing_volunteers',
              column: 'phone_ciphertext'
            })
          : 'REDACTED',
        email: v.email,
        homeBranchOrChurch: v.home_branch_or_church,
        primarySkill: v.primary_skill,
        preferredDepartment: v.preferred_department,
        verificationStatus: v.verification_status,
        verificationNote: v.verification_note,
        safeguardingStatus: v.safeguarding_status,
        safeguardingReference: canManageVolunteers ? v.safeguarding_reference : null,
        safeguardingClearedUntil: v.safeguarding_cleared_until,
        selfServiceToken: canManageVolunteers ? v.self_service_token : null,
        emergencyContact: canViewEmergencyContact
          ? (JSON.parse(
              this.crypto.decryptField(v.emergency_contact_ciphertext, dek, {
                tenantId: p.tenantId,
                departmentCode: 'VOLUNTEER_HR',
                table: 'standing_volunteers',
                column: 'emergency_contact_ciphertext'
              })
            ) as { name: string; phone: string; relation: string })
          : null
      }));
    });
  }

  @RequirePermission('volunteer:manage')
  @Patch('volunteers/:volunteerId/verify')
  async verifyVolunteer(
    @Param('volunteerId', ParseUUIDPipe) volunteerId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(VerifyVolunteerSchema, rawBody);
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const res = await client.query(
        `UPDATE standing_volunteers
         SET verification_status = $1, verification_note = $2
         WHERE id = $3 AND tenant_id = $4`,
        [input.verificationStatus, input.verificationNote ?? null, volunteerId, p.tenantId]
      );
      if (res.rowCount === 0) {
        throw new NotFoundException('Volunteer not found');
      }
      if (input.verificationStatus === 'SUSPENDED') {
        await client.query(
          `UPDATE badges
           SET is_revoked = true, revoked_reason = 'VOLUNTEER_SUSPENDED', revoked_at = now()
           WHERE tenant_id = $1 AND subject_type = 'VOLUNTEER' AND subject_id = $2`,
          [p.tenantId, volunteerId]
        );
      }
      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        action: 'VOLUNTEER_VERIFICATION_UPDATED',
        targetType: 'standing_volunteer',
        targetId: volunteerId,
        metadata: { verificationStatus: input.verificationStatus }
      });
      return { id: volunteerId, verificationStatus: input.verificationStatus };
    });
  }

  @RequirePermission('volunteer:manage')
  @Post('events/:eventId/volunteers/deploy')
  async deployVolunteer(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(DeployVolunteerToEventSchema, rawBody);
    const deploymentId = randomUUID();
    const badgeId = randomUUID();
    const badgeCode = generateShortBadgeCode('VOL');

    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const { ev, privKey } = await this.loadTenantDekAndEventKeys(client, p.tenantId, eventId);
      const volRes = await client.query<{
        full_name: string;
        verification_status: string;
        safeguarding_status: string;
        safeguarding_cleared_until: string | null;
      }>(
        `SELECT full_name, verification_status, safeguarding_status,
                safeguarding_cleared_until::text AS safeguarding_cleared_until
         FROM standing_volunteers WHERE id = $1 AND tenant_id = $2`,
        [input.volunteerId, p.tenantId]
      );
      const vol = volRes.rows[0];
      if (!vol) {
        throw new NotFoundException('Standing volunteer not found');
      }
      if (vol.verification_status !== 'VERIFIED') {
        throw new BadRequestException('Only VERIFIED standing volunteers can be deployed to an event');
      }
      if (isSafeguardingSensitiveDepartment(input.departmentCode as DepartmentCode)) {
        const todayIso = new Date().toISOString().slice(0, 10);
        const cleared =
          vol.safeguarding_status === 'CLEARED' &&
          vol.safeguarding_cleared_until !== null &&
          vol.safeguarding_cleared_until >= todayIso;
        if (!cleared) {
          throw new BadRequestException(
            `Department ${input.departmentCode} requires a current safeguarding clearance before deployment`
          );
        }
      }

      const nowSec = Math.floor(Date.now() / 1000);
      const expSec = Math.max(
        nowSec + 86400 * 7,
        Math.floor(new Date(`${ev.end_date}T23:59:59.000Z`).getTime() / 1000) + 86400 * 3
      );
      const qrToken = signQrBadgeToken(
        {
          v: 1,
          tid: p.tenantId,
          eid: eventId,
          bid: badgeId,
          sub: input.volunteerId,
          cat: 'VOLUNTEER',
          name: vol.full_name,
          grp: `${input.departmentCode} / ${input.teamName}`,
          iat: nowSec,
          exp: expSec
        } satisfies QrBadgeClaims,
        privKey
      );

      await client.query(
        `INSERT INTO badges (
          id, tenant_id, event_id, subject_type, subject_id, badge_code,
          category, holder_name, group_label, qr_token
        ) VALUES ($1, $2, $3, 'VOLUNTEER', $4, $5, 'VOLUNTEER', $6, $7, $8)`,
        [
          badgeId,
          p.tenantId,
          eventId,
          input.volunteerId,
          badgeCode,
          vol.full_name,
          `${input.departmentCode} / ${input.teamName}`,
          qrToken
        ]
      );

      await client.query(
        `INSERT INTO volunteer_deployments (
          id, tenant_id, event_id, volunteer_id, department_code, team_name,
          role_title, is_team_leader, badge_id
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          deploymentId,
          p.tenantId,
          eventId,
          input.volunteerId,
          input.departmentCode,
          input.teamName,
          input.roleTitle,
          input.isTeamLeader,
          badgeId
        ]
      );

      return {
        deploymentId,
        badgeId,
        badgeCode,
        qrToken,
        volunteerName: vol.full_name,
        ...input
      };
    });
  }

  @Get('events/:eventId/volunteers/deployments')
  async listDeployments(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertEventExists(client, p.tenantId, eventId);
      const res = await client.query<{
        id: string;
        volunteer_id: string;
        full_name: string;
        primary_skill: string;
        department_code: string;
        team_name: string;
        role_title: string;
        is_team_leader: boolean;
        badge_id: string | null;
        badge_code: string | null;
        qr_token: string | null;
      }>(
        `SELECT vd.id, vd.volunteer_id, sv.full_name, sv.primary_skill,
                vd.department_code, vd.team_name, vd.role_title, vd.is_team_leader,
                b.id AS badge_id, b.badge_code, b.qr_token
         FROM volunteer_deployments vd
         JOIN standing_volunteers sv ON sv.id = vd.volunteer_id
         LEFT JOIN badges b ON b.id = vd.badge_id
         WHERE vd.tenant_id = $1 AND vd.event_id = $2
         ORDER BY vd.department_code ASC, vd.is_team_leader DESC, sv.full_name ASC`,
        [p.tenantId, eventId]
      );
      return res.rows.map((r) => ({
        deploymentId: r.id,
        volunteerId: r.volunteer_id,
        fullName: r.full_name,
        primarySkill: r.primary_skill,
        departmentCode: r.department_code,
        teamName: r.team_name,
        roleTitle: r.role_title,
        isTeamLeader: r.is_team_leader,
        badgeId: r.badge_id,
        badgeCode: r.badge_code,
        qrToken: p.permissions.has('volunteer:manage') ? r.qr_token : null
      }));
    });
  }

  @RequirePermission('volunteer:manage')
  @Post('events/:eventId/shifts')
  async createDutyShift(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(CreateDutyShiftSchema, rawBody);
    const shiftId = randomUUID();
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertEventExists(client, p.tenantId, eventId);
      if (!(await this.isVenueLinkedToEvent(client, p.tenantId, eventId, input.venueId))) {
        throw new BadRequestException('Venue is not linked to this convention event');
      }
      for (const depId of input.assignedDeploymentIds) {
        const depCheck = await client.query(
          'SELECT 1 FROM volunteer_deployments WHERE id = $1 AND event_id = $2 AND tenant_id = $3',
          [depId, eventId, p.tenantId]
        );
        if (depCheck.rowCount === 0) {
          throw new BadRequestException(`Deployment ${depId} does not belong to this convention`);
        }
      }

      await client.query(
        `INSERT INTO duty_shifts (
          id, tenant_id, event_id, department_code, team_name, venue_id,
          shift_title, shift_date, starts_at, ends_at, required_headcount
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          shiftId,
          p.tenantId,
          eventId,
          input.departmentCode,
          input.teamName,
          input.venueId,
          input.shiftTitle,
          input.shiftDate,
          input.startsAtIso,
          input.endsAtIso,
          input.requiredHeadcount
        ]
      );

      for (const depId of input.assignedDeploymentIds) {
        await client.query(
          `INSERT INTO duty_shift_assignments (tenant_id, event_id, shift_id, deployment_id)
           VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
          [p.tenantId, eventId, shiftId, depId]
        );
      }
      return { id: shiftId, eventId, ...input };
    });
  }

  @Get('events/:eventId/shifts')
  async listDutyShifts(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertEventExists(client, p.tenantId, eventId);
      const shiftsRes = await client.query<{
        id: string;
        department_code: string;
        team_name: string;
        venue_name: string;
        shift_title: string;
        shift_date: string;
        starts_at: string;
        ends_at: string;
        required_headcount: number;
        assigned_count: string;
        checked_in_count: string;
      }>(
        `SELECT ds.id, ds.department_code, ds.team_name, v.name AS venue_name,
                ds.shift_title, ds.shift_date::text, ds.starts_at, ds.ends_at, ds.required_headcount,
                COUNT(dsa.id)::text AS assigned_count,
                COUNT(dsa.id) FILTER (WHERE dsa.attendance_status IN ('CHECKED_IN', 'COMPLETED'))::text AS checked_in_count
         FROM duty_shifts ds
         JOIN venues v ON v.id = ds.venue_id
         LEFT JOIN duty_shift_assignments dsa ON dsa.shift_id = ds.id
         WHERE ds.tenant_id = $1 AND ds.event_id = $2
         GROUP BY ds.id, ds.department_code, ds.team_name, v.name
         ORDER BY ds.shift_date ASC, ds.starts_at ASC`,
        [p.tenantId, eventId]
      );
      return shiftsRes.rows.map((s) => ({
        id: s.id,
        departmentCode: s.department_code,
        teamName: s.team_name,
        venueName: s.venue_name,
        shiftTitle: s.shift_title,
        shiftDate: s.shift_date,
        startsAtIso: s.starts_at,
        endsAtIso: s.ends_at,
        requiredHeadcount: s.required_headcount,
        assignedCount: Number(s.assigned_count),
        checkedInCount: Number(s.checked_in_count)
      }));
    });
  }

  @RequirePermission('volunteer:manage')
  @Post('events/:eventId/shifts/:shiftId/clock-in')
  async clockInShift(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Param('shiftId', ParseUUIDPipe) shiftId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(ClockInVolunteerShiftSchema, rawBody);
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const shiftOk = await client.query(
        'SELECT 1 FROM duty_shifts WHERE id = $1 AND event_id = $2 AND tenant_id = $3',
        [shiftId, eventId, p.tenantId]
      );
      if (shiftOk.rowCount === 0) {
        throw new NotFoundException('Duty shift not found in this convention');
      }
      const depOk = await client.query(
        'SELECT 1 FROM volunteer_deployments WHERE id = $1 AND event_id = $2 AND tenant_id = $3',
        [input.deploymentId, eventId, p.tenantId]
      );
      if (depOk.rowCount === 0) {
        throw new NotFoundException('Volunteer deployment not found in this convention');
      }
      await client.query(
        `INSERT INTO duty_shift_assignments (tenant_id, event_id, shift_id, deployment_id, attendance_status, checked_in_at)
         VALUES ($1, $2, $3, $4, $5, now())
         ON CONFLICT (shift_id, deployment_id) DO UPDATE
         SET attendance_status = EXCLUDED.attendance_status,
             checked_in_at = COALESCE(duty_shift_assignments.checked_in_at, now())`,
        [p.tenantId, eventId, shiftId, input.deploymentId, input.status]
      );
      return { shiftId, deploymentId: input.deploymentId, status: input.status };
    });
  }

  // ==========================================================================
  // Pillar 3: Accommodation & Transportation
  // ==========================================================================

  @RequirePermission('logistics:manage')
  @Post('events/:eventId/accommodation/requests')
  async createAccommodationRequest(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(CreateAccommodationRequestSchema, rawBody);
    const reqId = randomUUID();
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const delOk = await client.query(
        'SELECT 1 FROM delegates WHERE id = $1 AND event_id = $2 AND tenant_id = $3',
        [input.delegateId, eventId, p.tenantId]
      );
      if (delOk.rowCount === 0) {
        throw new NotFoundException('Delegate not found in this convention');
      }
      await client.query(
        `INSERT INTO accommodation_requests (
          id, tenant_id, event_id, delegate_id, priority_tier, requested_nights, accessibility_requirement
        ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          reqId,
          p.tenantId,
          eventId,
          input.delegateId,
          input.priorityTier,
          input.requestedNights,
          input.accessibilityRequirement ?? null
        ]
      );
      return { id: reqId, status: 'PENDING', ...input };
    });
  }

  @Get('events/:eventId/accommodation/requests')
  async listAccommodationRequests(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertEventExists(client, p.tenantId, eventId);
      const res = await client.query<{
        id: string;
        delegate_id: string;
        delegate_name: string;
        gender: string;
        branch_or_church: string;
        priority_tier: string;
        requested_nights: number;
        accessibility_requirement: string | null;
        status: string;
        allocated_room_id: string | null;
        room_label: string | null;
        hostel_name: string | null;
      }>(
        `SELECT ar.id, ar.delegate_id, d.full_name AS delegate_name, d.gender, d.branch_or_church,
                ar.priority_tier, ar.requested_nights, ar.accessibility_requirement, ar.status,
                ar.allocated_room_id, hr.room_label, v.name AS hostel_name
         FROM accommodation_requests ar
         JOIN delegates d ON d.id = ar.delegate_id
         LEFT JOIN hostel_rooms hr ON hr.id = ar.allocated_room_id
         LEFT JOIN venues v ON v.id = hr.venue_id
         WHERE ar.tenant_id = $1 AND ar.event_id = $2
         ORDER BY ar.created_at ASC`,
        [p.tenantId, eventId]
      );
      return res.rows.map((r) => ({
        id: r.id,
        delegateId: r.delegate_id,
        delegateName: r.delegate_name,
        gender: r.gender,
        branchOrChurch: r.branch_or_church,
        priorityTier: r.priority_tier,
        requestedNights: r.requested_nights,
        accessibilityRequirement: r.accessibility_requirement,
        status: r.status,
        allocatedRoomId: r.allocated_room_id,
        roomLabel: r.room_label,
        hostelName: r.hostel_name
      }));
    });
  }

  @RequirePermission('logistics:manage')
  @Post('events/:eventId/accommodation/allocate')
  async allocateHostelRoom(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(AllocateHostelRoomSchema, rawBody);
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      // Lock target hostel room FOR UPDATE to prevent concurrent bed over-allocation
      const roomRes = await client.query<{
        id: string;
        venue_id: string;
        room_label: string;
        gender_allocation: string;
        bed_capacity: number;
      }>(
        `SELECT id, venue_id, room_label, gender_allocation, bed_capacity
         FROM hostel_rooms WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
        [input.roomId, p.tenantId]
      );
      const room = roomRes.rows[0];
      if (!room) {
        throw new NotFoundException('Hostel room not found');
      }
      if (!(await this.isVenueLinkedToEvent(client, p.tenantId, eventId, room.venue_id))) {
        throw new BadRequestException('Hostel block is not linked to this convention event');
      }

      const reqRes = await client.query<{ id: string; gender: string }>(
        `SELECT ar.id, d.gender
         FROM accommodation_requests ar
         JOIN delegates d ON d.id = ar.delegate_id
         WHERE ar.id = $1 AND ar.event_id = $2 AND ar.tenant_id = $3 FOR UPDATE`,
        [input.requestId, eventId, p.tenantId]
      );
      const accReq = reqRes.rows[0];
      if (!accReq) {
        throw new NotFoundException('Accommodation request not found');
      }
      if (
        room.gender_allocation !== 'FAMILY' &&
        room.gender_allocation !== 'VIP' &&
        room.gender_allocation !== accReq.gender
      ) {
        throw new BadRequestException(
          `Hostel room ${room.room_label} is designated for ${room.gender_allocation} delegates`
        );
      }

      const occRes = await client.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM accommodation_requests
         WHERE tenant_id = $1 AND event_id = $2 AND allocated_room_id = $3 AND id <> $4`,
        [p.tenantId, eventId, room.id, input.requestId]
      );
      const occupiedBeds = Number(occRes.rows[0]?.cnt ?? '0');
      if (occupiedBeds >= room.bed_capacity) {
        throw new ConflictException(
          `Hostel room ${room.room_label} is at full capacity (${room.bed_capacity} beds)`
        );
      }

      await client.query(
        `UPDATE accommodation_requests
         SET status = 'ALLOCATED', allocated_room_id = $1, allocated_at = now()
         WHERE id = $2 AND event_id = $3 AND tenant_id = $4`,
        [room.id, input.requestId, eventId, p.tenantId]
      );

      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        departmentCode: 'ACCOMMODATION',
        action: 'HOSTEL_ROOM_ALLOCATED',
        targetType: 'accommodation_request',
        targetId: input.requestId,
        metadata: { roomId: room.id, roomLabel: room.room_label }
      });

      return {
        requestId: input.requestId,
        roomId: room.id,
        roomLabel: room.room_label,
        occupiedBeds: occupiedBeds + 1,
        bedCapacity: room.bed_capacity
      };
    });
  }

  @RequirePermission('logistics:manage')
  @Post('events/:eventId/transport/schedules')
  async createTransportSchedule(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(CreateTransportScheduleSchema, rawBody);
    const scheduleId = randomUUID();
    const driverPingToken = generateOpaqueToken(24);
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertEventExists(client, p.tenantId, eventId);
      if (!(await this.isVenueLinkedToEvent(client, p.tenantId, eventId, input.destinationVenueId))) {
        throw new BadRequestException('Destination venue is not linked to this convention event');
      }
      await client.query(
        `INSERT INTO transport_schedules (
          id, tenant_id, event_id, route_title, vehicle_plate_or_code, vehicle_type,
          seat_capacity, origin_label, destination_venue_id, departure_at, driver_name, driver_phone,
          driver_ping_token
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
          scheduleId,
          p.tenantId,
          eventId,
          input.routeTitle,
          input.vehiclePlateOrCode,
          input.vehicleType,
          input.seatCapacity,
          input.originLabel,
          input.destinationVenueId,
          input.departureAtIso,
          input.driverName,
          input.driverPhone,
          driverPingToken
        ]
      );
      return { id: scheduleId, status: 'SCHEDULED', driverPingToken, ...input };
    });
  }

  @Get('events/:eventId/transport/schedules')
  async listTransportSchedules(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertEventExists(client, p.tenantId, eventId);
      const res = await client.query<{
        id: string;
        route_title: string;
        vehicle_plate_or_code: string;
        vehicle_type: string;
        seat_capacity: number;
        origin_label: string;
        destination_name: string;
        departure_at: string;
        driver_name: string;
        driver_phone: string;
        status: string;
        actual_timestamp: string | null;
        manifest_count: string;
      }>(
        `SELECT ts.id, ts.route_title, ts.vehicle_plate_or_code, ts.vehicle_type,
                ts.seat_capacity, ts.origin_label, v.name AS destination_name,
                ts.departure_at, ts.driver_name, ts.driver_phone, ts.status, ts.actual_timestamp,
                COUNT(tmp.id)::text AS manifest_count
         FROM transport_schedules ts
         JOIN venues v ON v.id = ts.destination_venue_id
         LEFT JOIN transport_manifest_passengers tmp ON tmp.schedule_id = ts.id
         WHERE ts.tenant_id = $1 AND ts.event_id = $2
         GROUP BY ts.id, v.name
         ORDER BY ts.departure_at ASC`,
        [p.tenantId, eventId]
      );
      return res.rows.map((r) => ({
        id: r.id,
        routeTitle: r.route_title,
        vehiclePlateOrCode: r.vehicle_plate_or_code,
        vehicleType: r.vehicle_type,
        seatCapacity: r.seat_capacity,
        manifestCount: Number(r.manifest_count),
        originLabel: r.origin_label,
        destinationVenueName: r.destination_name,
        departureAtIso: r.departure_at,
        driverName: r.driver_name,
        driverPhone: r.driver_phone,
        status: r.status,
        actualTimestampIso: r.actual_timestamp
      }));
    });
  }

  @RequirePermission('logistics:manage')
  @Post('events/:eventId/transport/schedules/:scheduleId/passengers')
  async addManifestPassenger(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Param('scheduleId', ParseUUIDPipe) scheduleId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(AddTransportManifestPassengerSchema, rawBody);
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const delOk = await client.query(
        'SELECT 1 FROM delegates WHERE id = $1 AND event_id = $2 AND tenant_id = $3',
        [input.delegateId, eventId, p.tenantId]
      );
      if (delOk.rowCount === 0) {
        throw new NotFoundException('Delegate not found in this convention');
      }
      const schRes = await client.query<{ seat_capacity: number }>(
        `SELECT seat_capacity FROM transport_schedules
         WHERE id = $1 AND event_id = $2 AND tenant_id = $3 FOR UPDATE`,
        [scheduleId, eventId, p.tenantId]
      );
      const sch = schRes.rows[0];
      if (!sch) {
        throw new NotFoundException('Transport schedule not found');
      }
      const cntRes = await client.query<{ cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM transport_manifest_passengers WHERE schedule_id = $1',
        [scheduleId]
      );
      if (Number(cntRes.rows[0]?.cnt ?? '0') >= sch.seat_capacity) {
        throw new ConflictException('Vehicle manifest is at full seat capacity');
      }
      const manifestId = randomUUID();
      await client.query(
        `INSERT INTO transport_manifest_passengers (
          id, tenant_id, event_id, schedule_id, delegate_id, direction, special_transport_requirement, boarded_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, now())`,
        [
          manifestId,
          p.tenantId,
          eventId,
          scheduleId,
          input.delegateId,
          input.direction,
          input.specialTransportRequirement ?? null
        ]
      );
      return { id: manifestId, scheduleId, ...input };
    });
  }

  @RequirePermission('logistics:manage')
  @Patch('events/:eventId/transport/schedules/:scheduleId/status')
  async updateTransportStatus(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Param('scheduleId', ParseUUIDPipe) scheduleId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(UpdateTransportRunStatusSchema, rawBody);
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const upd = await client.query(
        `UPDATE transport_schedules
         SET status = $1, actual_timestamp = COALESCE($2::timestamptz, now())
         WHERE id = $3 AND event_id = $4 AND tenant_id = $5`,
        [input.status, input.actualTimestampIso ?? null, scheduleId, eventId, p.tenantId]
      );
      if (upd.rowCount === 0) {
        throw new NotFoundException('Transport schedule not found');
      }
      return { scheduleId, status: input.status };
    });
  }
}

@Module({
  controllers: [PublicPortalController, OperationsController],
  providers: [PublicPortalController]
})
export class OperationsModule {}
