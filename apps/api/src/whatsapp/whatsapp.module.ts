import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  Module,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards
} from '@nestjs/common';
import {
  WhatsAppInboundSchema,
  type DelegateLanguage,
  type WhatsAppIntent
} from '@convocationos/contracts';
import { computePhoneBlindIndex } from '@convocationos/crypto';
import {
  composeWhatsAppReply,
  estimateEtaMinutes,
  haversineKm,
  normalizeNigerianMsisdn,
  parseWhatsAppCommand,
  SimulatedWhatsAppProvider,
  type WhatsAppProvider,
  type WhatsAppReplyContext
} from '@convocationos/adapters';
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

interface DelegateSummary {
  delegateId: string;
  fullName: string;
  preferredLanguage: DelegateLanguage | null;
  accommodation: { roomLabel: string; venueName: string; status: string } | null;
  nextBus:
    | {
        routeTitle: string;
        departureAtIso: string;
        destinationVenue: string;
        destinationLatitude: number | null;
        destinationLongitude: number | null;
        lastLatitude: number | null;
        lastLongitude: number | null;
        lastSpeedKph: number | null;
        lastPingAtIso: string | null;
      }
    | null;
}

interface ScheduleEntry {
  title: string;
  venueName: string;
  startsAtIso: string;
}

@Controller('api/v1')
export class WhatsAppController {
  // Provider-agnostic outbound transport. Swap SimulatedWhatsAppProvider for a
  // Meta Cloud API / Termii / Africa's Talking implementation in production;
  // nothing else in this controller changes.
  private readonly provider: WhatsAppProvider = new SimulatedWhatsAppProvider();

  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(CryptoService) private readonly crypto: CryptoService,
    @Inject(AuditLedgerService) private readonly audit: AuditLedgerService,
    @Inject(RateLimiterService) private readonly rateLimiter: RateLimiterService
  ) {}

  /**
   * Unauthenticated inbound WhatsApp webhook (provider-neutral payload).
   * One shared number serves all tenants; the leading keyword routes to the
   * owning event. The sender is matched to a delegate via a tenant-scoped phone
   * blind index — plaintext phones are never stored or queried. All operational
   * reads/writes go through SECURITY DEFINER functions that enforce tenant/event
   * scoping internally, so no ambient DB session trust is required.
   */
  @Post('whatsapp/inbound')
  async handleInbound(@Body() rawBody: unknown, @Req() req: AuthenticatedRequest) {
    const ip = req.ip ?? req.socket?.remoteAddress ?? 'local';
    this.rateLimiter.enforce(`wa-inbound:${ip}`, 60, 60_000);

    const input = parseBody(WhatsAppInboundSchema, rawBody);
    const cmd = parseWhatsAppCommand(input.text);

    if (!cmd.keyword) {
      return {
        matched: false,
        intent: 'UNKNOWN' as WhatsAppIntent,
        reply:
          'Please start your message with your event keyword, e.g. "MYEVENT HELP".',
        delivered: false
      };
    }

    // 1. Resolve the event/tenant from the keyword (SECURITY DEFINER lookup).
    const resolved = await this.database.db.withPreAuthQuery(async (client) => {
      const r = await client.query<{
        tenant_id: string;
        event_id: string;
        event_name: string;
        org_name: string;
        wrapped_dek: string;
        whatsapp_credits: number;
      }>('SELECT * FROM resolve_whatsapp_event($1)', [cmd.keyword]);
      return r.rows[0] ?? null;
    });

    if (!resolved) {
      return {
        matched: false,
        intent: cmd.intent,
        reply:
          'Sorry, we could not recognise that event keyword. Please check the keyword and try again.',
        delivered: false
      };
    }

    // 2. Derive the tenant-scoped blind index for the sender's number.
    const dek = this.crypto.unwrapDek(resolved.wrapped_dek, resolved.tenant_id);
    const blindIndex = computePhoneBlindIndex(
      normalizeNigerianMsisdn(input.fromPhone),
      dek
    );

    // 3. Match delegate + gather read-only context via SECURITY DEFINER funcs.
    const { summary, sessions } = await this.database.db.withPreAuthQuery(async (client) => {
      const sumRes = await client.query<{ s: DelegateSummary | null }>(
        'SELECT whatsapp_delegate_summary($1, $2) AS s',
        [resolved.event_id, blindIndex]
      );
      const summaryRow = sumRes.rows[0]?.s ?? null;
      let scheduleRows: ScheduleEntry[] = [];
      if (cmd.intent === 'SCHEDULE') {
        const schedRes = await client.query<{ s: ScheduleEntry[] }>(
          'SELECT whatsapp_event_schedule($1) AS s',
          [resolved.event_id]
        );
        scheduleRows = schedRes.rows[0]?.s ?? [];
      }
      return { summary: summaryRow, sessions: scheduleRows };
    });

    const matched = summary !== null;
    const firstName = summary?.fullName?.split(/\s+/)[0] ?? null;
    const willLogLostItem =
      cmd.intent === 'LOST' && matched && cmd.argument.trim().length > 0;

    // Derive a live ETA for the delegate's next bus from its latest GPS snapshot.
    // Pings are simulated in tests; the geometry is identical for a real feed.
    let nextBusCtx: WhatsAppReplyContext['nextBus'] = null;
    if (summary?.nextBus) {
      const b = summary.nextBus;
      let liveEtaMinutes: number | null = null;
      if (
        b.lastLatitude !== null &&
        b.lastLongitude !== null &&
        b.destinationLatitude !== null &&
        b.destinationLongitude !== null
      ) {
        const distanceKm = haversineKm(
          b.lastLatitude,
          b.lastLongitude,
          b.destinationLatitude,
          b.destinationLongitude
        );
        liveEtaMinutes = estimateEtaMinutes(distanceKm, b.lastSpeedKph ?? null);
      }
      nextBusCtx = {
        routeTitle: b.routeTitle,
        departureAtIso: b.departureAtIso,
        destinationVenue: b.destinationVenue,
        liveEtaMinutes
      };
    }

    const replyCtx: WhatsAppReplyContext = {
      eventName: resolved.event_name,
      keyword: cmd.keyword,
      language: summary?.preferredLanguage ?? null,
      delegateFirstName: firstName,
      accommodation: summary?.accommodation ?? null,
      nextBus: nextBusCtx,
      upcomingSessions: sessions,
      lostItemReference: willLogLostItem ? 'LOGGED' : null
    };
    const reply = composeWhatsAppReply(cmd.intent, matched, replyCtx);

    // 4. Commit the interaction (credit metering + optional lost-item + inbound
    //    log) atomically, then audit it. Only a matched delegate's lost report
    //    is persisted.
    const commit = await this.database.db.withPreAuthQuery(async (client) => {
      const r = await client.query<{
        r: { creditsCharged: number; creditsRemaining: number; lostItemId: string | null };
      }>(
        'SELECT whatsapp_commit_interaction($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS r',
        [
          resolved.tenant_id,
          resolved.event_id,
          blindIndex,
          summary?.delegateId ?? null,
          cmd.intent,
          input.text,
          reply,
          input.providerMessageId,
          willLogLostItem ? cmd.argument : null,
          true
        ]
      );
      return r.rows[0]!.r;
    });

    // 5. Append to the tamper-evident audit ledger (no PII: blind index only).
    await this.database.db.withAuthSystemContext(resolved.tenant_id, async (client) => {
      await this.audit.append(client, {
        tenantId: resolved.tenant_id,
        actorUserId: null,
        action: 'WHATSAPP_INBOUND_PROCESSED',
        targetType: 'whatsapp_inbound',
        targetId: `${resolved.event_id}:${blindIndex.slice(0, 16)}`,
        metadata: { intent: cmd.intent, matched, creditsCharged: commit.creditsCharged }
      });
    });

    // 6. Hand the reply to the (simulated) outbound provider.
    const sendResult = await this.provider.send({ toPhone: input.fromPhone, body: reply });

    return {
      matched,
      intent: cmd.intent,
      reply,
      delivered: sendResult.accepted,
      creditsRemaining: commit.creditsRemaining
    };
  }

  /** Command Centre view of recent inbound WhatsApp self-service interactions. */
  @UseGuards(ConvocationAuthGuard)
  @RequirePermission('command:view')
  @Get('events/:eventId/whatsapp/inbound-log')
  async getInboundLog(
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
        throw new BadRequestException('Event not found');
      }
      const rows = await client.query<{
        id: string;
        intent: string;
        matched_delegate_id: string | null;
        reply_body: string;
        whatsapp_credits_used: number;
        created_at: string;
      }>(
        `SELECT id, intent, matched_delegate_id, reply_body, whatsapp_credits_used, created_at
         FROM whatsapp_inbound_messages
         WHERE tenant_id = $1 AND event_id = $2
         ORDER BY created_at DESC
         LIMIT 50`,
        [p.tenantId, eventId]
      );
      return rows.rows.map((r) => ({
        id: r.id,
        intent: r.intent,
        matched: r.matched_delegate_id !== null,
        replyBody: r.reply_body,
        whatsappCreditsUsed: r.whatsapp_credits_used,
        createdAt: r.created_at
      }));
    });
  }
}

@Module({
  controllers: [WhatsAppController]
})
export class WhatsAppModule {}
