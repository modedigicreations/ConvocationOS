import { sha256Hex } from '@convocationos/crypto';
import type { BadgeCategory, DelegateLanguage, WhatsAppIntent } from '@convocationos/contracts';

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export interface PrintableBadgeInput {
  organisationName: string;
  primaryColorHex: string;
  eventName: string;
  badgeCode: string;
  holderName: string;
  groupOrBranch: string;
  category: BadgeCategory;
  qrToken: string;
}

const CATEGORY_ACCENT: Record<BadgeCategory, { bg: string; label: string }> = {
  DELEGATE: { bg: '#0f766e', label: 'DELEGATE PASS' },
  VIP: { bg: '#b45309', label: 'VIP PROTOCOL ACCREDITED' },
  SPECIAL_GUEST: { bg: '#7c2d12', label: 'SPECIAL GUEST' },
  CLERGY: { bg: '#4338ca', label: 'OFFICIATING CLERGY' },
  VOLUNTEER: { bg: '#1d4ed8', label: 'WORKFORCE & OPERATIONS' }
};

/**
 * Generates an XML-safe, print-ready 420x620 SVG accreditation badge pass
 * incorporating a deterministic finder-aligned matrix visual derived from the signed CV1 token.
 */
export function renderPrintableBadgeSvg(input: PrintableBadgeInput): string {
  const safeColor = /^#[0-9a-fA-F]{6}$/.test(input.primaryColorHex)
    ? input.primaryColorHex
    : '#0f766e';
  const accent = CATEGORY_ACCENT[input.category] ?? CATEGORY_ACCENT.DELEGATE;
  const digest = sha256Hex(input.qrToken);
  const gridCells: string[] = [];
  const gridSize = 15;
  const cellPx = 8;
  const startX = 150;
  const startY = 390;

  for (let row = 0; row < gridSize; row += 1) {
    for (let col = 0; col < gridSize; col += 1) {
      const isFinder =
        (row < 4 && col < 4) ||
        (row < 4 && col >= gridSize - 4) ||
        (row >= gridSize - 4 && col < 4);
      let dark = false;
      if (isFinder) {
        const localR = row < 4 ? row : row - (gridSize - 4);
        const localC = col < 4 ? col : col - (gridSize - 4);
        dark =
          localR === 0 ||
          localR === 3 ||
          localC === 0 ||
          localC === 3 ||
          (localR >= 1 && localR <= 2 && localC >= 1 && localC <= 2);
      } else {
        const bitIdx = (row * gridSize + col) % (digest.length * 4);
        const hexNibble = parseInt(digest[Math.floor(bitIdx / 4)]!, 16);
        dark = ((hexNibble >> (bitIdx % 4)) & 1) === 1;
      }
      if (dark) {
        gridCells.push(
          `<rect x="${startX + col * cellPx}" y="${startY + row * cellPx}" width="${cellPx}" height="${cellPx}" fill="#0f172a" />`
        );
      }
    }
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 420 600" width="420" height="600" role="img" aria-label="${escapeXml(input.holderName)} accreditation badge">`,
    `  <rect x="4" y="4" width="412" height="592" rx="22" fill="#ffffff" stroke="#cbd5e1" stroke-width="2" />`,
    `  <rect x="4" y="4" width="412" height="118" rx="22" fill="${safeColor}" />`,
    `  <text x="210" y="48" text-anchor="middle" fill="#ffffff" font-family="system-ui, sans-serif" font-size="15" font-weight="700" letter-spacing="1">${escapeXml(input.organisationName.toUpperCase().slice(0, 38))}</text>`,
    `  <text x="210" y="78" text-anchor="middle" fill="#e2e8f0" font-family="system-ui, sans-serif" font-size="18" font-weight="800">${escapeXml(input.eventName.slice(0, 36))}</text>`,
    `  <rect x="44" y="142" width="332" height="38" rx="19" fill="${accent.bg}" />`,
    `  <text x="210" y="166" text-anchor="middle" fill="#ffffff" font-family="system-ui, sans-serif" font-size="14" font-weight="800" letter-spacing="1.5">${escapeXml(accent.label)}</text>`,
    `  <text x="210" y="236" text-anchor="middle" fill="#0f172a" font-family="system-ui, sans-serif" font-size="24" font-weight="800">${escapeXml(input.holderName.slice(0, 28))}</text>`,
    `  <text x="210" y="270" text-anchor="middle" fill="#475569" font-family="system-ui, sans-serif" font-size="15" font-weight="600">${escapeXml(input.groupOrBranch.slice(0, 38))}</text>`,
    `  <text x="210" y="308" text-anchor="middle" fill="#0f172a" font-family="ui-monospace, monospace" font-size="14" font-weight="700">ID: ${escapeXml(input.badgeCode)}</text>`,
    `  <rect x="138" y="378" width="144" height="144" rx="12" fill="#f8fafc" stroke="#94a3b8" stroke-width="1.5" />`,
    ...gridCells.map((c) => `  ${c}`),
    `  <text x="210" y="556" text-anchor="middle" fill="#64748b" font-family="system-ui, sans-serif" font-size="11" font-weight="600">Ed25519 OFFLINE-VERIFIABLE CREDENTIAL (CV1)</text>`,
    `</svg>`
  ].join('\n');
}

export interface MeteredDispatchRequest {
  channel: 'SMS' | 'WHATSAPP' | 'COMMAND_RADIO_LOG';
  recipientCount: number;
  availableSmsCredits: number;
  availableWhatsappCredits: number;
  messageBody: string;
}

export interface MeteredDispatchOutcome {
  allowed: boolean;
  smsCreditsConsumed: number;
  whatsappCreditsConsumed: number;
  providerReceiptId: string;
  rejectionReason?: string;
}

export class MeteredCommunicationDispatcher {
  evaluateAndDispatch(req: MeteredDispatchRequest): MeteredDispatchOutcome {
    if (req.channel === 'COMMAND_RADIO_LOG') {
      return {
        allowed: true,
        smsCreditsConsumed: 0,
        whatsappCreditsConsumed: 0,
        providerReceiptId: `RADIO-${Date.now()}`
      };
    }
    const segments = Math.max(1, Math.ceil(req.messageBody.length / 160));
    const requiredCredits = req.recipientCount * segments;
    if (req.channel === 'SMS') {
      if (req.availableSmsCredits < requiredCredits) {
        return {
          allowed: false,
          smsCreditsConsumed: 0,
          whatsappCreditsConsumed: 0,
          providerReceiptId: '',
          rejectionReason: `Insufficient SMS credits: need ${requiredCredits}, available ${req.availableSmsCredits}`
        };
      }
      return {
        allowed: true,
        smsCreditsConsumed: requiredCredits,
        whatsappCreditsConsumed: 0,
        providerReceiptId: `SMS-${Date.now()}-${requiredCredits}`
      };
    }
    if (req.availableWhatsappCredits < req.recipientCount) {
      return {
        allowed: false,
        smsCreditsConsumed: 0,
        whatsappCreditsConsumed: 0,
        providerReceiptId: '',
        rejectionReason: `Insufficient WhatsApp credits: need ${req.recipientCount}, available ${req.availableWhatsappCredits}`
      };
    }
    return {
      allowed: true,
      smsCreditsConsumed: 0,
      whatsappCreditsConsumed: req.recipientCount,
      providerReceiptId: `WA-${Date.now()}-${req.recipientCount}`
    };
  }
}

// ============================================================================
// WhatsApp Two-Way Delegate Self-Service
// ============================================================================

/**
 * Normalise a human-entered phone number to a canonical Nigerian-first E.164-ish
 * form so that a number captured at registration and the sender id delivered by
 * the WhatsApp provider produce the SAME blind index. Deterministic and pure.
 */
export function normalizeNigerianMsisdn(raw: string): string {
  let digits = raw.replace(/[^\d+]/g, '');
  if (digits.startsWith('+')) digits = digits.slice(1);
  digits = digits.replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  // Local 0XXXXXXXXXX (11 digits) -> 234XXXXXXXXXX
  if (digits.length === 11 && digits.startsWith('0')) {
    digits = `234${digits.slice(1)}`;
  } else if (digits.length === 10) {
    // Bare 10-digit national number without trunk 0 -> assume NG mobile
    digits = `234${digits}`;
  }
  return `+${digits}`;
}

// ============================================================================
// Geo / ETA helpers for live bus tracking
// ============================================================================

/** Great-circle distance between two lat/lng points, in kilometres. */
export function haversineKm(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const R = 6371;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(bLat - aLat);
  const dLng = toRad(bLng - aLng);
  const lat1 = toRad(aLat);
  const lat2 = toRad(bLat);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.sin(dLng / 2) ** 2 * Math.cos(lat1) * Math.cos(lat2);
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Estimate minutes-to-arrival from remaining distance and current speed.
 * Returns null when the vehicle is effectively stationary (speed too low to
 * produce a meaningful estimate) or inputs are missing.
 */
export function estimateEtaMinutes(
  distanceKm: number | null | undefined,
  speedKph: number | null | undefined
): number | null {
  if (distanceKm === null || distanceKm === undefined) return null;
  if (speedKph === null || speedKph === undefined || speedKph < 3) return null;
  return Math.max(1, Math.round((distanceKm / speedKph) * 60));
}

export interface WhatsAppOutboundMessage {
  toPhone: string;
  body: string;
}

export interface WhatsAppSendResult {
  providerMessageId: string;
  accepted: boolean;
}

/**
 * Provider-agnostic outbound WhatsApp transport. A production deployment swaps in
 * a Meta Cloud API / Termii / Africa's Talking implementation; nothing else in
 * the routing layer changes.
 */
export interface WhatsAppProvider {
  readonly name: string;
  send(message: WhatsAppOutboundMessage): Promise<WhatsAppSendResult>;
}

/**
 * In-memory provider used for local dev and tests. Mirrors how
 * MeteredCommunicationDispatcher already simulates dispatch: it records what it
 * "sent" so callers/tests can assert on it, and never touches the network.
 */
export class SimulatedWhatsAppProvider implements WhatsAppProvider {
  readonly name = 'SIMULATED';
  readonly sent: WhatsAppOutboundMessage[] = [];

  async send(message: WhatsAppOutboundMessage): Promise<WhatsAppSendResult> {
    this.sent.push(message);
    return {
      providerMessageId: `WAOUT-${Date.now()}-${this.sent.length}`,
      accepted: true
    };
  }
}

export interface ParsedWhatsAppCommand {
  keyword: string | null;
  intent: WhatsAppIntent;
  argument: string;
}

const INTENT_SYNONYMS: Record<string, WhatsAppIntent> = {
  HELP: 'HELP',
  MENU: 'HELP',
  HI: 'HELP',
  HELLO: 'HELP',
  START: 'HELP',
  ROOM: 'ROOM',
  BED: 'ROOM',
  ACCOMMODATION: 'ROOM',
  HOSTEL: 'ROOM',
  LODGING: 'ROOM',
  BUS: 'BUS',
  TRANSPORT: 'BUS',
  SHUTTLE: 'BUS',
  RIDE: 'BUS',
  SCHEDULE: 'SCHEDULE',
  PROGRAM: 'SCHEDULE',
  PROGRAMME: 'SCHEDULE',
  SESSIONS: 'SCHEDULE',
  AGENDA: 'SCHEDULE',
  LOST: 'LOST',
  FOUND: 'LOST',
  MISSING: 'LOST'
};

/**
 * Parse an inbound message of the form "<KEYWORD> <INTENT> <free text...>".
 * The leading keyword identifies the event (one shared WhatsApp number serves
 * all tenants). A keyword with no recognised intent word resolves to HELP so the
 * delegate always gets a usable menu back.
 */
export function parseWhatsAppCommand(text: string): ParsedWhatsAppCommand {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    return { keyword: null, intent: 'HELP', argument: '' };
  }
  const keyword = tokens[0]!.toUpperCase();
  if (tokens.length === 1) {
    return { keyword, intent: 'HELP', argument: '' };
  }
  const intentWord = tokens[1]!.toUpperCase();
  const intent = INTENT_SYNONYMS[intentWord];
  if (!intent) {
    return { keyword, intent: 'UNKNOWN', argument: tokens.slice(1).join(' ') };
  }
  return { keyword, intent, argument: tokens.slice(2).join(' ') };
}

export interface WhatsAppReplyContext {
  eventName: string;
  keyword: string;
  /** Delegate's stored language preference. Unset/unsupported falls back to English. */
  language?: DelegateLanguage | null;
  delegateFirstName?: string | null;
  accommodation?: { roomLabel: string; venueName: string; status: string } | null;
  nextBus?: {
    routeTitle: string;
    departureAtIso: string;
    destinationVenue: string;
    /** Live minutes-to-arrival from the latest driver GPS ping, when available. */
    liveEtaMinutes?: number | null;
  } | null;
  upcomingSessions?: Array<{ title: string; venueName: string; startsAtIso: string }>;
  lostItemReference?: string | null;
}

interface ReplyPhrasePack {
  helpIntro: (eventName: string) => string;
  helpRoom: string;
  helpBus: string;
  helpSchedule: string;
  helpLost: string;
  noMatch: (eventName: string, keyword: string) => string;
  hi: (name: string) => string;
  room: (roomLabel: string, venueName: string, status: string) => string;
  roomNone: string;
  busDeparts: (routeTitle: string, destination: string, departIso: string) => string;
  busEta: (minutes: number) => string;
  busNone: string;
  scheduleIntro: string;
  scheduleNone: string;
  lostLogged: string;
  lostPrompt: (keyword: string) => string;
}

/**
 * Languages with fully-translated self-service reply templates. A delegate's
 * stored preference may be ANY DelegateLanguage; unsupported ones fall back to
 * English here until vetted translations are added. The dispatch is keyed by
 * language, so adding a pack is a localized, low-risk change.
 */
type SupportedReplyLanguage = 'EN' | 'PCM';

function resolveReplyLanguage(lang: DelegateLanguage | null | undefined): SupportedReplyLanguage {
  return lang === 'PCM' ? 'PCM' : 'EN';
}

const REPLY_PACKS: Record<SupportedReplyLanguage, ReplyPhrasePack> = {
  EN: {
    helpIntro: (e) => `Welcome to ${e}. Reply with:`,
    helpRoom: 'your accommodation',
    helpBus: 'your next shuttle',
    helpSchedule: 'upcoming sessions',
    helpLost: 'report a lost item',
    noMatch: (e, k) =>
      `We could not match your number to a registered delegate for ${e}.\nPlease register first, then try again, or reply "${k} HELP".`,
    hi: (n) => `Hi ${n}. `,
    room: (r, v, s) => `Your accommodation: Room ${r} at ${v} (${s}).`,
    roomNone: 'You have no accommodation allocated yet. Please check with the Accommodation desk.',
    busDeparts: (r, d, iso) => `Next shuttle: "${r}" to ${d}, departing ${iso}.`,
    busEta: (m) => ` Live ETA ~${m} min.`,
    busNone: 'You are not on an upcoming transport manifest. Please check with the Transport desk.',
    scheduleIntro: 'Upcoming sessions:',
    scheduleNone: 'No upcoming sessions are scheduled right now.',
    lostLogged: 'Your lost-item report has been logged. Lost & Found will reach out if it is matched.',
    lostPrompt: (k) => `Please describe the lost item, e.g. "${k} LOST black backpack".`
  },
  PCM: {
    helpIntro: (e) => `You welcome to ${e}. Reply with:`,
    helpRoom: 'where you go sleep',
    helpBus: 'your next bus',
    helpSchedule: 'program wey dey come',
    helpLost: 'report something wey lost',
    noMatch: (e, k) =>
      `We no fit match your number to any delegate wey register for ${e}.\nAbeg register first, then try again, or reply "${k} HELP".`,
    hi: (n) => `Hello ${n}. `,
    room: (r, v, s) => `Your room na Room ${r} for ${v} (${s}).`,
    roomNone: 'Dem never give you room yet. Abeg check the Accommodation desk.',
    busDeparts: (r, d, iso) => `Your next bus: "${r}" to ${d}, e go leave ${iso}.`,
    busEta: (m) => ` E go reach in about ${m} min.`,
    busNone: 'You no dey any bus manifest wey dey come. Abeg check the Transport desk.',
    scheduleIntro: 'Program wey dey come:',
    scheduleNone: 'No program dey for now.',
    lostLogged: 'We don log your lost item. Lost & Found go reach you if dem find am.',
    lostPrompt: (k) => `Abeg talk wetin you lost, like "${k} LOST black bag".`
  }
};

function helpMenu(ctx: WhatsAppReplyContext, pack: ReplyPhrasePack): string {
  return [
    pack.helpIntro(ctx.eventName),
    `• ${ctx.keyword} ROOM — ${pack.helpRoom}`,
    `• ${ctx.keyword} BUS — ${pack.helpBus}`,
    `• ${ctx.keyword} SCHEDULE — ${pack.helpSchedule}`,
    `• ${ctx.keyword} LOST <item> — ${pack.helpLost}`
  ].join('\n');
}

/** Compose the delegate-facing reply body for a routed intent, in their language. Pure. */
export function composeWhatsAppReply(
  intent: WhatsAppIntent,
  matched: boolean,
  ctx: WhatsAppReplyContext
): string {
  const pack = REPLY_PACKS[resolveReplyLanguage(ctx.language)];
  if (!matched && intent !== 'HELP') {
    return pack.noMatch(ctx.eventName, ctx.keyword);
  }
  const hi = ctx.delegateFirstName ? pack.hi(ctx.delegateFirstName) : '';
  switch (intent) {
    case 'HELP':
      return helpMenu(ctx, pack);
    case 'ROOM':
      return ctx.accommodation
        ? `${hi}${pack.room(ctx.accommodation.roomLabel, ctx.accommodation.venueName, ctx.accommodation.status)}`
        : `${hi}${pack.roomNone}`;
    case 'BUS': {
      if (!ctx.nextBus) return `${hi}${pack.busNone}`;
      const base = pack.busDeparts(
        ctx.nextBus.routeTitle,
        ctx.nextBus.destinationVenue,
        ctx.nextBus.departureAtIso
      );
      const eta =
        ctx.nextBus.liveEtaMinutes !== null && ctx.nextBus.liveEtaMinutes !== undefined
          ? pack.busEta(ctx.nextBus.liveEtaMinutes)
          : '';
      return `${hi}${base}${eta}`;
    }
    case 'SCHEDULE': {
      const sessions = ctx.upcomingSessions ?? [];
      if (sessions.length === 0) {
        return `${hi}${pack.scheduleNone}`;
      }
      return [`${hi}${pack.scheduleIntro}`]
        .concat(sessions.map((s) => `• ${s.title} — ${s.venueName} @ ${s.startsAtIso}`))
        .join('\n');
    }
    case 'LOST':
      return ctx.lostItemReference
        ? `${hi}${pack.lostLogged}`
        : `${hi}${pack.lostPrompt(ctx.keyword)}`;
    case 'UNKNOWN':
    default:
      return helpMenu(ctx, pack);
  }
}
