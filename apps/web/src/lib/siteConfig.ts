/**
 * Central marketing / legal site configuration.
 *
 * NOTE FOR THE OPERATOR: confirm the legal entity name, registered address,
 * governing-law jurisdiction and contact addresses with your own counsel before
 * publishing. These are sensible defaults, not legal advice.
 */
export const siteConfig = {
  productName: 'ConvocationOS',
  tagline: 'Command-centre calm for your largest gatherings.',
  operatorLegalName: 'Mode Digital Creations',
  operatorShortName: 'Mode Digital Creations',
  // Public role addresses on the operator's domain — verify these mailboxes exist.
  contact: {
    general: 'hello@modedigitalcreations.ng',
    support: 'support@modedigitalcreations.ng',
    privacy: 'privacy@modedigitalcreations.ng',
    legal: 'legal@modedigitalcreations.ng'
  },
  governingLaw: 'the Federal Republic of Nigeria',
  jurisdiction: 'the courts of Lagos State, Nigeria',
  // Keep in step when the policies change.
  policyLastUpdatedIso: '2026-12-18',
  policyLastUpdatedLabel: '18 December 2026'
} as const;

export function formatPolicyDate(): string {
  return siteConfig.policyLastUpdatedLabel;
}
