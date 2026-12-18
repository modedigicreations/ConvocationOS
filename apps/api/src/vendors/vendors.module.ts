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
  AccreditVendorSchema,
  CreateEventVendorSchema,
  RecordVendorCommissionSchema
} from '@convocationos/contracts';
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
export class VendorsController {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(AuditLedgerService) private readonly audit: AuditLedgerService
  ) {}

  private async assertEventExists(client: pg.PoolClient, tenantId: string, eventId: string): Promise<void> {
    const r = await client.query('SELECT 1 FROM events WHERE id = $1 AND tenant_id = $2', [eventId, tenantId]);
    if (r.rowCount === 0) throw new NotFoundException('Event not found');
  }

  private async assertVenueLinked(
    client: pg.PoolClient,
    tenantId: string,
    eventId: string,
    venueId: string
  ): Promise<void> {
    const r = await client.query(
      'SELECT 1 FROM event_venues WHERE tenant_id = $1 AND event_id = $2 AND venue_id = $3',
      [tenantId, eventId, venueId]
    );
    if (r.rowCount === 0) throw new BadRequestException('Allocated venue is not linked to this convention event');
  }

  @RequirePermission('logistics:manage')
  @Post('events/:eventId/vendors')
  async createVendor(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(CreateEventVendorSchema, rawBody);
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertEventExists(client, p.tenantId, eventId);
      const dup = await client.query(
        'SELECT 1 FROM event_vendors WHERE tenant_id = $1 AND event_id = $2 AND lower(business_name) = lower($3)',
        [p.tenantId, eventId, input.businessName]
      );
      if (dup.rowCount && dup.rowCount > 0) {
        throw new BadRequestException('A vendor with that business name already exists for this event');
      }
      const ins = await client.query<{ id: string }>(
        `INSERT INTO event_vendors (
          tenant_id, event_id, business_name, contact_name, contact_phone,
          category, commission_rate_bps, created_by_user_id
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        RETURNING id`,
        [
          p.tenantId,
          eventId,
          input.businessName,
          input.contactName,
          input.contactPhone,
          input.category,
          input.commissionRateBps,
          p.userId
        ]
      );
      const vendorId = ins.rows[0]!.id;
      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        action: 'VENDOR_REGISTERED',
        targetType: 'event_vendor',
        targetId: vendorId,
        metadata: { businessName: input.businessName, category: input.category }
      });
      return { id: vendorId, accreditationStatus: 'PENDING', ...input };
    });
  }

  @RequirePermission('logistics:manage')
  @Patch('events/:eventId/vendors/:vendorId/accreditation')
  async accreditVendor(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Param('vendorId', ParseUUIDPipe) vendorId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(AccreditVendorSchema, rawBody);
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertEventExists(client, p.tenantId, eventId);
      if (input.allocatedVenueId) {
        await this.assertVenueLinked(client, p.tenantId, eventId, input.allocatedVenueId);
      }
      const allocate = input.accreditationStatus === 'ACCREDITED';
      const upd = await client.query<{ id: string }>(
        `UPDATE event_vendors
         SET accreditation_status = $1,
             stall_label = COALESCE($2, stall_label),
             allocated_venue_id = COALESCE($3, allocated_venue_id),
             allocated_at = CASE WHEN $4 THEN now() ELSE allocated_at END
         WHERE id = $5 AND event_id = $6 AND tenant_id = $7
         RETURNING id`,
        [
          input.accreditationStatus,
          input.stallLabel ?? null,
          input.allocatedVenueId ?? null,
          allocate,
          vendorId,
          eventId,
          p.tenantId
        ]
      );
      if (upd.rowCount === 0) throw new NotFoundException('Vendor not found');
      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        action: 'VENDOR_ACCREDITATION_UPDATED',
        targetType: 'event_vendor',
        targetId: vendorId,
        metadata: {
          status: input.accreditationStatus,
          stallLabel: input.stallLabel ?? null,
          allocatedVenueId: input.allocatedVenueId ?? null
        }
      });
      return { vendorId, accreditationStatus: input.accreditationStatus };
    });
  }

  @RequirePermission('logistics:manage')
  @Post('events/:eventId/vendors/:vendorId/commission')
  async recordCommission(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Param('vendorId', ParseUUIDPipe) vendorId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    const input = parseBody(RecordVendorCommissionSchema, rawBody);
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertEventExists(client, p.tenantId, eventId);
      const vend = await client.query<{ commission_rate_bps: number; accreditation_status: string }>(
        'SELECT commission_rate_bps, accreditation_status FROM event_vendors WHERE id = $1 AND event_id = $2 AND tenant_id = $3',
        [vendorId, eventId, p.tenantId]
      );
      const vendor = vend.rows[0];
      if (!vendor) throw new NotFoundException('Vendor not found');
      if (vendor.accreditation_status !== 'ACCREDITED') {
        throw new BadRequestException('Commission can only be recorded for an ACCREDITED vendor');
      }
      // Integer-minor arithmetic: no floating point on money.
      const commissionAmountMinor = Math.floor(
        (input.grossAmountMinor * vendor.commission_rate_bps) / 10_000
      );
      const ins = await client.query<{ id: string }>(
        `INSERT INTO vendor_commission_records (
          tenant_id, event_id, vendor_id, period_label, gross_amount_minor,
          commission_amount_minor, note, recorded_by_user_id
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        RETURNING id`,
        [
          p.tenantId,
          eventId,
          vendorId,
          input.periodLabel,
          input.grossAmountMinor,
          commissionAmountMinor,
          input.note ?? null,
          p.userId
        ]
      );
      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        action: 'VENDOR_COMMISSION_RECORDED',
        targetType: 'event_vendor',
        targetId: vendorId,
        metadata: {
          periodLabel: input.periodLabel,
          grossAmountMinor: input.grossAmountMinor,
          commissionAmountMinor
        }
      });
      return {
        id: ins.rows[0]!.id,
        vendorId,
        grossAmountMinor: input.grossAmountMinor,
        commissionAmountMinor,
        commissionRateBps: vendor.commission_rate_bps
      };
    });
  }

  @RequirePermission('command:view')
  @Get('events/:eventId/vendors')
  async listVendors(
    @Param('eventId', ParseUUIDPipe) eventId: string,
    @Req() req: AuthenticatedRequest
  ) {
    const p = req.principal!;
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      await this.assertEventExists(client, p.tenantId, eventId);
      const res = await client.query<{
        id: string;
        business_name: string;
        contact_name: string;
        contact_phone: string;
        category: string;
        accreditation_status: string;
        commission_rate_bps: number;
        stall_label: string | null;
        allocated_venue_name: string | null;
        gross_total_minor: string;
        commission_total_minor: string;
      }>(
        `SELECT ev.id, ev.business_name, ev.contact_name, ev.contact_phone, ev.category,
                ev.accreditation_status, ev.commission_rate_bps, ev.stall_label,
                v.name AS allocated_venue_name,
                COALESCE(SUM(vcr.gross_amount_minor), 0)::text AS gross_total_minor,
                COALESCE(SUM(vcr.commission_amount_minor), 0)::text AS commission_total_minor
         FROM event_vendors ev
         LEFT JOIN venues v ON v.id = ev.allocated_venue_id
         LEFT JOIN vendor_commission_records vcr ON vcr.vendor_id = ev.id
         WHERE ev.tenant_id = $1 AND ev.event_id = $2
         GROUP BY ev.id, v.name
         ORDER BY ev.business_name ASC`,
        [p.tenantId, eventId]
      );
      return res.rows.map((r) => ({
        id: r.id,
        businessName: r.business_name,
        contactName: r.contact_name,
        contactPhone: r.contact_phone,
        category: r.category,
        accreditationStatus: r.accreditation_status,
        commissionRateBps: r.commission_rate_bps,
        stallLabel: r.stall_label,
        allocatedVenueName: r.allocated_venue_name,
        grossTotalMinor: Number(r.gross_total_minor),
        commissionTotalMinor: Number(r.commission_total_minor)
      }));
    });
  }
}

@Module({
  controllers: [VendorsController]
})
export class VendorsModule {}
