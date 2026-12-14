import { sha256Hex } from '@convocationos/crypto';
import type { BadgeCategory } from '@convocationos/contracts';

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
