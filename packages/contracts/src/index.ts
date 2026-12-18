import { z } from 'zod';

export const DEPARTMENT_CODES = [
  'REGISTRATION',
  'TRANSPORTATION',
  'MEDICAL',
  'ACCOMMODATION',
  'WELFARE',
  'PROTOCOL',
  'SECURITY',
  'LOGISTICS',
  'EXECUTIVE'
] as const;

export type DepartmentCode = (typeof DEPARTMENT_CODES)[number];

export const DEPARTMENT_LABELS: Record<DepartmentCode, string> = {
  REGISTRATION: 'Registration',
  TRANSPORTATION: 'Transportation',
  MEDICAL: 'Medical',
  ACCOMMODATION: 'Accommodation',
  WELFARE: 'Welfare',
  PROTOCOL: 'Protocol',
  SECURITY: 'Security',
  LOGISTICS: 'Logistics & Facilities',
  EXECUTIVE: 'Executive & Command'
};

export const DEPARTMENT_STATUSES = [
  'OPERATIONAL',
  'ATTENTION_REQUIRED',
  'REPORTING_PENDING',
  'CRITICAL'
] as const;

export type DepartmentStatus = (typeof DEPARTMENT_STATUSES)[number];

export const DEPARTMENT_STATUS_LABELS: Record<DepartmentStatus, string> = {
  OPERATIONAL: 'Operational',
  ATTENTION_REQUIRED: 'Attention required',
  REPORTING_PENDING: 'Reporting pending',
  CRITICAL: 'Critical escalation'
};

export const ORG_ROLES = [
  'ORG_OWNER',
  'ORG_ADMIN',
  'OPERATIONS_DIRECTOR',
  'EXECUTIVE_VIEWER',
  'DEPARTMENT_STAFF'
] as const;

export type OrgRole = (typeof ORG_ROLES)[number];

export const DEPARTMENT_ROLES = [
  'DEPT_HEAD',
  'TEAM_LEADER',
  'FIELD_OFFICER'
] as const;

export type DepartmentRole = (typeof DEPARTMENT_ROLES)[number];

export const PRIVACY_CLASSIFICATIONS = [
  'EVENT_SHARED',
  'DEPARTMENT_INTERNAL',
  'DEPARTMENT_CONFIDENTIAL'
] as const;

export type PrivacyClassification = (typeof PRIVACY_CLASSIFICATIONS)[number];

export const PERMISSIONS = [
  'org:manage',
  'facility:manage',
  'event:manage',
  'event:duplicate',
  'delegate:manage',
  'protocol:vip_accredit',
  'attendance:checkin',
  'volunteer:manage',
  'logistics:manage',
  'command:view',
  'command:operate',
  'command:broadcast',
  'medical:confidential',
  'welfare:operate',
  'welfare:confidential',
  'executive:view',
  'budget:approve'
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export const STEP_UP_MFA_PERMISSIONS: ReadonlySet<Permission> = new Set<Permission>([
  'event:duplicate',
  'protocol:vip_accredit',
  'command:broadcast',
  'budget:approve'
]);

const BASE_ORG_ROLE_PERMISSIONS: Record<OrgRole, readonly Permission[]> = {
  ORG_OWNER: [
    'org:manage',
    'facility:manage',
    'event:manage',
    'event:duplicate',
    'delegate:manage',
    'attendance:checkin',
    'volunteer:manage',
    'logistics:manage',
    'command:view',
    'command:operate',
    'command:broadcast',
    'welfare:operate',
    'executive:view',
    'budget:approve'
  ],
  ORG_ADMIN: [
    'org:manage',
    'facility:manage',
    'event:manage',
    'event:duplicate',
    'delegate:manage',
    'attendance:checkin',
    'volunteer:manage',
    'logistics:manage',
    'command:view',
    'command:operate',
    'command:broadcast',
    'welfare:operate',
    'executive:view',
    'budget:approve'
  ],
  OPERATIONS_DIRECTOR: [
    'facility:manage',
    'event:manage',
    'event:duplicate',
    'delegate:manage',
    'attendance:checkin',
    'volunteer:manage',
    'logistics:manage',
    'command:view',
    'command:operate',
    'welfare:operate',
    'executive:view'
  ],
  EXECUTIVE_VIEWER: [
    'command:view',
    'executive:view'
  ],
  DEPARTMENT_STAFF: [
    'command:view'
  ]
};

export interface DepartmentMembershipClaim {
  departmentCode: DepartmentCode;
  departmentRole: DepartmentRole;
}

export function resolveEffectivePermissions(
  orgRole: OrgRole,
  memberships: readonly DepartmentMembershipClaim[]
): Set<Permission> {
  const perms = new Set<Permission>(BASE_ORG_ROLE_PERMISSIONS[orgRole] ?? []);
  for (const m of memberships) {
    perms.add('command:operate');
    if (m.departmentCode === 'REGISTRATION') {
      perms.add('delegate:manage');
      perms.add('attendance:checkin');
    }
    if (m.departmentCode === 'PROTOCOL') {
      perms.add('delegate:manage');
      perms.add('attendance:checkin');
      if (m.departmentRole === 'DEPT_HEAD' || m.departmentRole === 'TEAM_LEADER') {
        perms.add('protocol:vip_accredit');
      }
    }
    if (m.departmentCode === 'ACCOMMODATION' || m.departmentCode === 'TRANSPORTATION' || m.departmentCode === 'LOGISTICS') {
      perms.add('logistics:manage');
      if (m.departmentRole === 'DEPT_HEAD') {
        perms.add('facility:manage');
      }
    }
    if (m.departmentCode === 'MEDICAL') {
      perms.add('medical:confidential');
    }
    if (m.departmentCode === 'WELFARE') {
      perms.add('welfare:operate');
      perms.add('welfare:confidential');
    }
    if (m.departmentCode === 'SECURITY') {
      perms.add('attendance:checkin');
      if (m.departmentRole === 'DEPT_HEAD') {
        perms.add('command:broadcast');
      }
    }
    if (m.departmentRole === 'DEPT_HEAD' || m.departmentRole === 'TEAM_LEADER') {
      perms.add('volunteer:manage');
    }
  }
  return perms;
}

/**
 * Principle #2 & #4 Enforcement:
 * Even ORG_OWNER, ORG_ADMIN, and EXECUTIVE_VIEWER cannot inspect raw
 * DEPARTMENT_CONFIDENTIAL records (e.g. Medical clinical triage notes or
 * Welfare personal hardship case notes) unless they are explicitly assigned
 * to that specific department. Leadership receives aggregated rollups only.
 */
export function canReadConfidentialDepartmentRecord(
  memberships: readonly DepartmentMembershipClaim[],
  targetDepartment: DepartmentCode
): boolean {
  return memberships.some((m) => m.departmentCode === targetDepartment);
}

// ============================================================================
// Authentication, Staff & Step-Up MFA Schemas
// ============================================================================

export const BootstrapOrganisationSchema = z.object({
  organisationName: z.string().trim().min(3).max(140),
  organisationSlug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9-]{3,60}$/, 'Slug must be lowercase alphanumeric with hyphens'),
  primaryColorHex: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .default('#0f766e'),
  ownerFullName: z.string().trim().min(2).max(120),
  ownerEmail: z.string().trim().email().max(180),
  ownerPassword: z.string().min(12).max(128)
});

export type BootstrapOrganisationInput = z.infer<typeof BootstrapOrganisationSchema>;

export const LoginSchema = z.object({
  email: z.string().trim().email().max(180),
  password: z.string().min(1).max(128),
  organisationSlug: z.string().trim().toLowerCase().min(3).max(60),
  totpCode: z
    .string()
    .trim()
    .regex(/^\d{6}$/)
    .optional()
});

export type LoginInput = z.infer<typeof LoginSchema>;

export const RefreshTokenSchema = z.object({
  refreshToken: z.string().min(24).max(512)
});

export const SetupTotpRequestSchema = z
  .object({
    currentTotpCode: z
      .string()
      .trim()
      .regex(/^\d{6}$/)
      .optional()
  })
  .default({});

export const VerifyTotpSetupSchema = z.object({
  totpCode: z.string().trim().regex(/^\d{6}$/)
});

export const MintStepUpTokenSchema = z.object({
  totpCode: z.string().trim().regex(/^\d{6}$/),
  purpose: z.enum([
    'event:duplicate',
    'protocol:vip_accredit',
    'command:broadcast',
    'budget:approve'
  ])
});

export const CreateStaffUserSchema = z.object({
  fullName: z.string().trim().min(2).max(120),
  email: z.string().trim().email().max(180),
  password: z.string().min(12).max(128),
  orgRole: z.enum(ORG_ROLES),
  departmentMemberships: z
    .array(
      z.object({
        departmentCode: z.enum(DEPARTMENT_CODES),
        departmentRole: z.enum(DEPARTMENT_ROLES)
      })
    )
    .max(9)
    .default([])
});

export type CreateStaffUserInput = z.infer<typeof CreateStaffUserSchema>;

// ============================================================================
// Permanent Organisation, Multi-Venue Facilities, SOPs & Commercial Credits
// ============================================================================

export const VENUE_CATEGORIES = [
  'CAMP',
  'AUDITORIUM',
  'HOSTEL',
  'DINING_HALL',
  'MEDICAL_POST',
  'TRANSIT_HUB',
  'PRAYER_PAVILION'
] as const;

export type VenueCategory = (typeof VENUE_CATEGORIES)[number];

export const CreateVenueFacilitySchema = z.object({
  name: z.string().trim().min(2).max(140),
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{2,24}$/),
  category: z.enum(VENUE_CATEGORIES),
  campusName: z.string().trim().min(2).max(120),
  capacity: z.number().int().min(1).max(2_000_000),
  accessibilityNotes: z.string().trim().max(400).optional(),
  // Optional geolocation powers live bus-ETA estimates to this venue.
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional()
});

export type CreateVenueFacilityInput = z.infer<typeof CreateVenueFacilitySchema>;

export const CreateHostelRoomSchema = z.object({
  venueId: z.string().uuid(),
  roomLabel: z.string().trim().min(1).max(60),
  genderAllocation: z.enum(['MALE', 'FEMALE', 'FAMILY', 'VIP']),
  bedCapacity: z.number().int().min(1).max(500),
  isAccessible: z.boolean().default(false)
});

export type CreateHostelRoomInput = z.infer<typeof CreateHostelRoomSchema>;

export const CreateSopProcedureSchema = z.object({
  departmentCode: z.enum(DEPARTMENT_CODES),
  title: z.string().trim().min(3).max(160),
  checklistItems: z.array(z.string().trim().min(2).max(240)).min(1).max(30),
  versionLabel: z.string().trim().min(1).max(24).default('v1.0')
});

export const TopUpCommsCreditsSchema = z.object({
  smsCreditsDelta: z.number().int().min(0).max(5_000_000).default(0),
  whatsappCreditsDelta: z.number().int().min(0).max(5_000_000).default(0),
  referenceNote: z.string().trim().min(2).max(200)
});

export const UpdatePortalBrandingSchema = z.object({
  portalTagline: z.string().trim().min(3).max(200),
  primaryColorHex: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  customPortalEnabled: z.boolean(),
  subscriptionPlan: z.enum(['ANNUAL_MINISTRY', 'ANNUAL_ENTERPRISE_MULTI_CAMP'])
});

// ============================================================================
// Conventions / Events & Reusable Event Template Duplication
// ============================================================================

export const CreateEventSchema = z
  .object({
    name: z.string().trim().min(3).max(160),
    slug: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9-]{3,64}$/),
    theme: z.string().trim().max(200).optional(),
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    expectedAttendance: z.number().int().min(10).max(5_000_000),
    venueIds: z.array(z.string().uuid()).min(1).max(100),
    activeDepartments: z
      .array(z.enum(DEPARTMENT_CODES))
      .min(1)
      .default([
        'REGISTRATION',
        'TRANSPORTATION',
        'MEDICAL',
        'ACCOMMODATION',
        'WELFARE',
        'PROTOCOL',
        'SECURITY'
      ]),
    publicRegistrationOpen: z.boolean().default(true)
  })
  .refine((v) => v.endDate >= v.startDate, {
    message: 'endDate must be on or after startDate',
    path: ['endDate']
  });

export type CreateEventInput = z.infer<typeof CreateEventSchema>;

export const SetEventRegistrationSchema = z.object({
  open: z.boolean()
});

export type SetEventRegistrationInput = z.infer<typeof SetEventRegistrationSchema>;

export const CreateEventSessionSchema = z
  .object({
    title: z.string().trim().min(2).max(160),
    sessionDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    dayNumber: z.number().int().min(1).max(60),
    period: z.enum(['MORNING', 'AFTERNOON', 'EVENING', 'VIGIL', 'PLENARY']),
    venueId: z.string().uuid(),
    startsAtIso: z.string().datetime(),
    endsAtIso: z.string().datetime()
  })
  .refine((v) => new Date(v.endsAtIso).getTime() > new Date(v.startsAtIso).getTime(), {
    message: 'endsAtIso must be after startsAtIso',
    path: ['endsAtIso']
  });

export const DuplicateEventSchema = z
  .object({
    newName: z.string().trim().min(3).max(160),
    newSlug: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9-]{3,64}$/),
    newTheme: z.string().trim().max(200).optional(),
    newStartDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    newEndDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    copySessions: z.boolean().default(true),
    copyBudgetLines: z.boolean().default(true),
    copyShiftTemplates: z.boolean().default(true),
    copyWelfareSupplyPlan: z.boolean().default(true),
    publicRegistrationOpen: z.boolean().default(true)
  })
  .refine((v) => v.newEndDate >= v.newStartDate, {
    message: 'newEndDate must be on or after newStartDate',
    path: ['newEndDate']
  });

export type DuplicateEventInput = z.infer<typeof DuplicateEventSchema>;

// ============================================================================
// Pillar 1: Delegates, VIP Accreditation, Signed Ed25519 QR & Attendance
// ============================================================================

export const BADGE_CATEGORIES = [
  'DELEGATE',
  'VIP',
  'SPECIAL_GUEST',
  'CLERGY',
  'VOLUNTEER'
] as const;

export type BadgeCategory = (typeof BADGE_CATEGORIES)[number];

export const QrBadgeClaimsSchema = z.object({
  v: z.literal(1),
  tid: z.string().uuid(),
  eid: z.string().uuid(),
  bid: z.string().uuid(),
  sub: z.string().uuid(),
  cat: z.enum(BADGE_CATEGORIES),
  name: z.string().min(1).max(120),
  grp: z.string().max(120),
  iat: z.number().int(),
  exp: z.number().int()
});

export type QrBadgeClaims = z.infer<typeof QrBadgeClaimsSchema>;

// Delegate communication language preference. Nigeria is multilingual; a
// delegate's preferred language drives WhatsApp self-service replies.
export const DELEGATE_LANGUAGES = ['EN', 'PCM', 'YO', 'IG', 'HA'] as const;
export type DelegateLanguage = (typeof DELEGATE_LANGUAGES)[number];
export const DELEGATE_LANGUAGE_LABELS: Record<DelegateLanguage, string> = {
  EN: 'English',
  PCM: 'Nigerian Pidgin',
  YO: 'Yorùbá',
  IG: 'Igbo',
  HA: 'Hausa'
};

export const RegisterDelegateItemSchema = z.object({
  fullName: z.string().trim().min(2).max(120),
  phone: z.string().trim().min(6).max(32),
  email: z.string().trim().email().max(180).optional(),
  gender: z.enum(['MALE', 'FEMALE']),
  branchOrChurch: z.string().trim().min(2).max(140),
  category: z.enum(['DELEGATE', 'VIP', 'SPECIAL_GUEST', 'CLERGY']).default('DELEGATE'),
  requiresAccommodation: z.boolean().default(false),
  specialNeedsNote: z.string().trim().max(300).optional(),
  protocolSecurityNote: z.string().trim().max(400).optional(),
  preferredLanguage: z.enum(DELEGATE_LANGUAGES).default('EN')
});

export const GroupRegistrationSchema = z.object({
  branchOrChurch: z.string().trim().min(2).max(140),
  coordinatorName: z.string().trim().min(2).max(120),
  coordinatorPhone: z.string().trim().min(6).max(32),
  delegates: z.array(RegisterDelegateItemSchema).min(1).max(250)
});

export const AccreditVipDelegateSchema = z.object({
  accreditationStatus: z.enum(['APPROVED', 'REVOKED']),
  protocolClearanceLevel: z.enum(['STANDARD_VIP', 'PLATFORM_CLERGY', 'DIPLOMATIC_GUEST']),
  protocolConfidentialNote: z.string().trim().max(500).optional()
});

export const RecordAttendanceCheckinSchema = z.object({
  qrToken: z.string().min(32).max(2048),
  sessionId: z.string().uuid(),
  venueId: z.string().uuid(),
  gateLabel: z.string().trim().min(1).max(60).default('MAIN-GATE')
});

// ============================================================================
// Pillar 2: Volunteer & Workforce Management
// ============================================================================

export const CreateStandingVolunteerSchema = z.object({
  fullName: z.string().trim().min(2).max(120),
  phone: z.string().trim().min(6).max(32),
  email: z.string().trim().email().max(180).optional(),
  homeBranchOrChurch: z.string().trim().min(2).max(140),
  primarySkill: z.string().trim().min(2).max(100),
  preferredDepartment: z.enum(DEPARTMENT_CODES),
  emergencyContactName: z.string().trim().min(2).max(120),
  emergencyContactPhone: z.string().trim().min(6).max(32),
  emergencyContactRelation: z.string().trim().min(2).max(60)
});

export const VerifyVolunteerSchema = z.object({
  verificationStatus: z.enum(['VERIFIED', 'SUSPENDED']),
  verificationNote: z.string().trim().max(240).optional()
});

export const DeployVolunteerToEventSchema = z.object({
  volunteerId: z.string().uuid(),
  departmentCode: z.enum(DEPARTMENT_CODES),
  teamName: z.string().trim().min(2).max(100),
  roleTitle: z.string().trim().min(2).max(80).default('Field Volunteer'),
  isTeamLeader: z.boolean().default(false)
});

export const CreateDutyShiftSchema = z
  .object({
    departmentCode: z.enum(DEPARTMENT_CODES),
    teamName: z.string().trim().min(2).max(100),
    venueId: z.string().uuid(),
    shiftTitle: z.string().trim().min(2).max(120),
    shiftDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    startsAtIso: z.string().datetime(),
    endsAtIso: z.string().datetime(),
    requiredHeadcount: z.number().int().min(1).max(5000),
    assignedDeploymentIds: z.array(z.string().uuid()).max(500).default([])
  })
  .refine((v) => new Date(v.endsAtIso).getTime() > new Date(v.startsAtIso).getTime(), {
    message: 'endsAtIso must be after startsAtIso',
    path: ['endsAtIso']
  });

export const ClockInVolunteerShiftSchema = z.object({
  deploymentId: z.string().uuid(),
  status: z.enum(['CHECKED_IN', 'COMPLETED', 'RELIEVED'])
});

// ============================================================================
// Pillar 3: Accommodation & Transportation
// ============================================================================

export const CreateAccommodationRequestSchema = z.object({
  delegateId: z.string().uuid(),
  priorityTier: z.enum(['STANDARD', 'ELDERLY_ACCESSIBLE', 'NURSING_FAMILY', 'VIP_GUEST']).default('STANDARD'),
  requestedNights: z.number().int().min(1).max(30),
  accessibilityRequirement: z.string().trim().max(300).optional()
});

export const AllocateHostelRoomSchema = z.object({
  requestId: z.string().uuid(),
  roomId: z.string().uuid()
});

export const CreateTransportScheduleSchema = z.object({
  routeTitle: z.string().trim().min(3).max(160),
  vehiclePlateOrCode: z.string().trim().min(2).max(40),
  vehicleType: z.enum(['COASTER_BUS', 'LUXURY_COACH', 'SHUTTLE_VAN', 'ACCESSIBLE_SHUTTLE', 'PROTOCOL_CONVOY']),
  seatCapacity: z.number().int().min(1).max(200),
  originLabel: z.string().trim().min(2).max(120),
  destinationVenueId: z.string().uuid(),
  departureAtIso: z.string().datetime(),
  driverName: z.string().trim().min(2).max(120),
  driverPhone: z.string().trim().min(6).max(32)
});

export const AddTransportManifestPassengerSchema = z.object({
  delegateId: z.string().uuid(),
  direction: z.enum(['ARRIVAL', 'DEPARTURE', 'INTER_VENUE']),
  specialTransportRequirement: z.string().trim().max(240).optional()
});

export const UpdateTransportRunStatusSchema = z.object({
  status: z.enum(['SCHEDULED', 'BOARDING', 'IN_TRANSIT', 'ARRIVED', 'COMPLETED']),
  actualTimestampIso: z.string().datetime().optional()
});

// ============================================================================
// Pillar 4: Event Command Centre (Status, Incidents, Medical, Lost&Found, Comms)
// ============================================================================

export const UpdateDepartmentStatusSchema = z.object({
  departmentCode: z.enum(DEPARTMENT_CODES),
  status: z.enum(DEPARTMENT_STATUSES),
  headline: z.string().trim().min(3).max(200),
  activeHeadcount: z.number().int().min(0).max(500_000).default(0),
  openBlockersCount: z.number().int().min(0).max(10_000).default(0)
});

export const INCIDENT_SEVERITIES = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] as const;
export type IncidentSeverity = (typeof INCIDENT_SEVERITIES)[number];

export const CreateIncidentReportSchema = z.object({
  category: z.enum(['CROWD_SAFETY', 'SECURITY', 'POWER_UTILITY', 'TRAFFIC', 'CHILD_SAFETY', 'OTHER']),
  severity: z.enum(INCIDENT_SEVERITIES),
  venueId: z.string().uuid(),
  title: z.string().trim().min(3).max(160),
  operationalSummary: z.string().trim().min(3).max(600),
  confidentialSecurityNotes: z.string().trim().max(1000).optional()
});

export const EscalateIncidentSchema = z.object({
  status: z.enum(['OPEN', 'ESCALATED', 'CONTAINED', 'RESOLVED']),
  severity: z.enum(INCIDENT_SEVERITIES).optional(),
  resolutionSummary: z.string().trim().max(500).optional()
});

/**
 * Medical Response Request:
 * - `dispatchZoneSummary` & `severity` are visible to Command Centre dispatchers (non-PII).
 * - `patientFullName`, `delegateBadgeId`, `clinicalTriageNotes`, `vitalSignsAndTreatment`
 *   are stored in `medical_confidential_cases` protected by MEDICAL-only PostgreSQL RLS
 *   AND per-tenant AES-256-GCM envelope encryption with MEDICAL department AAD.
 */
export const CreateMedicalResponseSchema = z.object({
  venueId: z.string().uuid(),
  severity: z.enum(INCIDENT_SEVERITIES),
  dispatchZoneSummary: z.string().trim().min(3).max(200),
  patientFullName: z.string().trim().min(2).max(120),
  patientAgeGroup: z.enum(['CHILD', 'YOUTH', 'ADULT', 'SENIOR']),
  clinicalTriageNotes: z.string().trim().min(3).max(1200),
  treatmentProvided: z.string().trim().max(1000).optional()
});

export const UpdateMedicalDispatchStatusSchema = z.object({
  status: z.enum(['DISPATCHED', 'TREATING', 'STABILIZED', 'REFERRED_HOSPITAL', 'CLOSED']),
  treatmentProvided: z.string().trim().max(1000).optional()
});

export const CreateLostAndFoundSchema = z.object({
  itemType: z.enum(['LOST_REPORT', 'FOUND_ITEM']),
  itemDescription: z.string().trim().min(3).max(240),
  venueId: z.string().uuid(),
  reporterContact: z.string().trim().min(3).max(140)
});

export const ResolveLostAndFoundSchema = z.object({
  status: z.enum(['OPEN', 'MATCHED', 'RETURNED_TO_OWNER']),
  claimantSummary: z.string().trim().max(240).optional()
});

export const CreateFacilityIssueSchema = z.object({
  venueId: z.string().uuid(),
  issueType: z.enum(['SANITATION', 'SOUND_AV', 'GENERATOR_POWER', 'WATER_SUPPLY', 'SEATING_TENT', 'LIGHTING']),
  severity: z.enum(INCIDENT_SEVERITIES),
  description: z.string().trim().min(3).max(400)
});

export const CreateEmergencyBroadcastSchema = z.object({
  channel: z.enum(['SMS', 'WHATSAPP', 'COMMAND_RADIO_LOG']),
  audienceScope: z.enum(['ALL_TEAM_LEADERS', 'MEDICAL_AND_SECURITY', 'TRANSPORT_DRIVERS', 'ALL_REGISTERED_DELEGATES']),
  recipientCount: z.number().int().min(1).max(1_000_000),
  messageBody: z.string().trim().min(4).max(480)
});

// ============================================================================
// Pillar 5: Welfare & Resource Distribution
// ============================================================================

export const CreateWelfareInventoryItemSchema = z.object({
  skuCode: z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{2,32}$/),
  itemName: z.string().trim().min(2).max(140),
  category: z.enum(['MEAL_PACK', 'WATER_BEVERAGE', 'RELIEF_STIPEND', 'MEDICAL_CONSUMABLE', 'VOLUNTEER_REFRESHMENT']),
  unitLabel: z.string().trim().min(1).max(32).default('packs'),
  initialQuantity: z.number().int().min(0).max(10_000_000)
});

export const AllocateResourceToDepartmentSchema = z.object({
  inventoryItemId: z.string().uuid(),
  targetDepartmentCode: z.enum(DEPARTMENT_CODES),
  quantity: z.number().int().min(1).max(1_000_000),
  purposeNote: z.string().trim().min(2).max(200)
});

export const RecordWelfareDistributionSchema = z.object({
  inventoryItemId: z.string().uuid(),
  qrToken: z.string().min(32).max(2048),
  distributionWindow: z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{3,40}$/),
  quantity: z.number().int().min(1).max(50).default(1),
  venueId: z.string().uuid()
});

/**
 * Confidential Individual Welfare Request:
 * Protected by WELFARE-only PostgreSQL RLS + AES-256-GCM envelope encryption.
 * Executives see only aggregated counts & categories, never private beneficiary hardship details.
 */
export const CreateConfidentialWelfareRequestSchema = z.object({
  requestCategory: z.enum(['EMERGENCY_TRAVEL_AID', 'FOOD_ASSISTANCE', 'FAMILY_SUPPORT', 'ACCESSIBILITY_SUPPORT']),
  beneficiaryName: z.string().trim().min(2).max(120),
  beneficiaryPhone: z.string().trim().min(6).max(32),
  confidentialCaseNotes: z.string().trim().min(3).max(1200),
  approvedReliefAmountMinor: z.number().int().min(0).max(100_000_000).default(0)
});

// ============================================================================
// Pillar 6: Executive Reporting & Accountability (Budgets & Expenditures)
// ============================================================================

export const CreateBudgetLineSchema = z.object({
  departmentCode: z.enum(DEPARTMENT_CODES),
  lineTitle: z.string().trim().min(3).max(160),
  currencyCode: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).default('NGN'),
  allocatedAmountMinor: z.number().int().min(0).max(1_000_000_000_000)
});

export const CreateExpenditureRecordSchema = z.object({
  budgetLineId: z.string().uuid(),
  vendorOrPayee: z.string().trim().min(2).max(140),
  description: z.string().trim().min(3).max(300),
  amountMinor: z.number().int().min(1).max(1_000_000_000_000),
  receiptReference: z.string().trim().min(2).max(80)
});

export const ApproveExpenditureSchema = z.object({
  approvalStatus: z.enum(['APPROVED', 'REJECTED']),
  reviewNote: z.string().trim().max(240).optional()
});

// ============================================================================
// Offline-First Batch Synchronisation Contract
// ============================================================================

export const OfflineMutationSchema = z.discriminatedUnion('mutationType', [
  z.object({
    clientMutationId: z.string().uuid(),
    mutationType: z.literal('ATTENDANCE_CHECKIN'),
    deviceLabel: z.string().trim().min(1).max(80),
    clientRecordedAt: z.string().datetime(),
    qrToken: z.string().min(32).max(2048),
    sessionId: z.string().uuid(),
    venueId: z.string().uuid(),
    gateLabel: z.string().trim().min(1).max(60).default('OFFLINE-GATE')
  }),
  z.object({
    clientMutationId: z.string().uuid(),
    mutationType: z.literal('VOLUNTEER_SHIFT_CHECKIN'),
    deviceLabel: z.string().trim().min(1).max(80),
    clientRecordedAt: z.string().datetime(),
    shiftId: z.string().uuid(),
    deploymentId: z.string().uuid()
  }),
  z.object({
    clientMutationId: z.string().uuid(),
    mutationType: z.literal('WELFARE_DISTRIBUTION'),
    deviceLabel: z.string().trim().min(1).max(80),
    clientRecordedAt: z.string().datetime(),
    inventoryItemId: z.string().uuid(),
    qrToken: z.string().min(32).max(2048),
    distributionWindow: z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{3,40}$/),
    quantity: z.number().int().min(1).max(50).default(1),
    venueId: z.string().uuid()
  }),
  z.object({
    clientMutationId: z.string().uuid(),
    mutationType: z.literal('FIELD_INCIDENT_LOG'),
    deviceLabel: z.string().trim().min(1).max(80),
    clientRecordedAt: z.string().datetime(),
    category: z.enum(['CROWD_SAFETY', 'SECURITY', 'POWER_UTILITY', 'TRAFFIC', 'CHILD_SAFETY', 'OTHER']),
    severity: z.enum(INCIDENT_SEVERITIES),
    venueId: z.string().uuid(),
    title: z.string().trim().min(3).max(160),
    operationalSummary: z.string().trim().min(3).max(600)
  })
]);

export type OfflineMutation = z.infer<typeof OfflineMutationSchema>;

export const OfflineSyncBatchSchema = z.object({
  mutations: z.array(OfflineMutationSchema).min(1).max(200)
});

export type OfflineSyncBatchInput = z.infer<typeof OfflineSyncBatchSchema>;

// ============================================================================
// WhatsApp Two-Way Delegate Self-Service Engagement
// ============================================================================

/** Supported self-service intents a delegate can trigger over WhatsApp. */
export const WHATSAPP_INTENTS = ['HELP', 'ROOM', 'BUS', 'SCHEDULE', 'LOST', 'UNKNOWN'] as const;
export type WhatsAppIntent = (typeof WHATSAPP_INTENTS)[number];

/**
 * Provider-neutral inbound WhatsApp message. Concrete providers (Meta Cloud API,
 * Termii, Africa's Talking, ...) are normalised into this shape by the webhook
 * adapter before the router sees them.
 */
export const WhatsAppInboundSchema = z.object({
  fromPhone: z.string().trim().min(6).max(32),
  text: z.string().trim().min(1).max(1000),
  providerMessageId: z.string().trim().max(200).default(''),
  receivedAtIso: z.string().datetime().optional()
});

export type WhatsAppInboundInput = z.infer<typeof WhatsAppInboundSchema>;

// ============================================================================
// Command Centre: Live Crowd-Density & Capacity Safety Board
// ============================================================================

export const CROWD_DENSITY_BANDS = ['NORMAL', 'WATCH', 'HIGH', 'CRITICAL'] as const;
export type CrowdDensityBand = (typeof CROWD_DENSITY_BANDS)[number];

/**
 * Lower bound (inclusive) of utilisation percent for each density band.
 * Crowd-crush risk at large gatherings rises sharply near capacity, so the
 * HIGH/CRITICAL thresholds are deliberately conservative.
 */
export const CROWD_DENSITY_BAND_THRESHOLDS: Record<CrowdDensityBand, number> = {
  NORMAL: 0,
  WATCH: 70,
  HIGH: 85,
  CRITICAL: 95
};

export const CROWD_DENSITY_BAND_LABELS: Record<CrowdDensityBand, string> = {
  NORMAL: 'Normal',
  WATCH: 'Watch',
  HIGH: 'High density',
  CRITICAL: 'Critical — at/over capacity'
};

/** Classify a venue's live utilisation percent into a crowd-density band. */
export function classifyCrowdDensityBand(utilizationPercent: number): CrowdDensityBand {
  if (utilizationPercent >= CROWD_DENSITY_BAND_THRESHOLDS.CRITICAL) return 'CRITICAL';
  if (utilizationPercent >= CROWD_DENSITY_BAND_THRESHOLDS.HIGH) return 'HIGH';
  if (utilizationPercent >= CROWD_DENSITY_BAND_THRESHOLDS.WATCH) return 'WATCH';
  return 'NORMAL';
}

export interface VenueOccupancySnapshot {
  venueId: string;
  venueName: string;
  venueCode: string;
  category: VenueCategory;
  capacity: number;
  activeSessionCount: number;
  liveOccupancy: number;
  cumulativeCheckins: number;
  utilizationPercent: number;
  densityBand: CrowdDensityBand;
}

export interface CrowdSafetyBoard {
  eventId: string;
  generatedAtIso: string;
  totalCapacity: number;
  totalLiveOccupancy: number;
  overallUtilizationPercent: number;
  highestBand: CrowdDensityBand;
  venuesInCriticalCount: number;
  venuesInHighOrCriticalCount: number;
  venues: VenueOccupancySnapshot[];
}

// ============================================================================
// Offline-First Batch Synchronisation Contract (outcome types)
// ============================================================================

export type OfflineSyncOutcomeStatus =
  | 'APPLIED'
  | 'IDEMPOTENT_REPLAY'
  | 'CONFLICT_DUPLICATE'
  | 'REJECTED_INVALID_BADGE'
  | 'REJECTED_REVOKED_BADGE'
  | 'REJECTED_STOCK_OR_RULE'
  | 'REJECTED_PERMISSION';

export interface OfflineSyncMutationReceipt {
  clientMutationId: string;
  mutationType: OfflineMutation['mutationType'];
  outcome: OfflineSyncOutcomeStatus;
  detail: string;
  serverProcessedAt: string;
}

// ============================================================================
// Wave 2 — Child-Safety Safeguarding
// ============================================================================

/**
 * Departments whose volunteers work with minors / vulnerable people and must
 * therefore hold a current safeguarding clearance before deployment.
 */
export const SAFEGUARDING_SENSITIVE_DEPARTMENTS = [
  'MEDICAL',
  'WELFARE',
  'SECURITY',
  'PROTOCOL'
] as const satisfies readonly DepartmentCode[];

export function isSafeguardingSensitiveDepartment(dept: DepartmentCode): boolean {
  return (SAFEGUARDING_SENSITIVE_DEPARTMENTS as readonly DepartmentCode[]).includes(dept);
}

export const SAFEGUARDING_STATUSES = [
  'NOT_SUBMITTED',
  'SUBMITTED',
  'CLEARED',
  'REJECTED',
  'EXPIRED'
] as const;
export type SafeguardingStatus = (typeof SAFEGUARDING_STATUSES)[number];

export const SAFEGUARDING_STATUS_LABELS: Record<SafeguardingStatus, string> = {
  NOT_SUBMITTED: 'Not submitted',
  SUBMITTED: 'Submitted — pending review',
  CLEARED: 'Cleared',
  REJECTED: 'Rejected',
  EXPIRED: 'Expired'
};

export const SetVolunteerSafeguardingSchema = z.object({
  safeguardingStatus: z.enum(SAFEGUARDING_STATUSES),
  // Reference to the vetting record (e.g. police report / reference check id).
  safeguardingReference: z.string().trim().max(120).optional(),
  // Required when CLEARED: the date the clearance lapses.
  clearedUntil: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  note: z.string().trim().max(240).optional()
});
export type SetVolunteerSafeguardingInput = z.infer<typeof SetVolunteerSafeguardingSchema>;

export const RELATIONSHIP_TO_MINOR = [
  'PARENT',
  'GUARDIAN',
  'SIBLING',
  'RELATIVE',
  'CHAPERONE'
] as const;
export type RelationshipToMinor = (typeof RELATIONSHIP_TO_MINOR)[number];

/** Link a minor delegate to a guardian delegate, proven by the guardian's signed QR. */
export const EstablishGuardianshipSchema = z.object({
  minorDelegateId: z.string().uuid(),
  guardianQrToken: z.string().min(32).max(2048),
  relationship: z.enum(RELATIONSHIP_TO_MINOR).default('GUARDIAN')
});
export type EstablishGuardianshipInput = z.infer<typeof EstablishGuardianshipSchema>;

export const MINOR_MOVEMENT_DIRECTIONS = ['IN', 'OUT'] as const;
export type MinorMovementDirection = (typeof MINOR_MOVEMENT_DIRECTIONS)[number];

/**
 * Record a guarded minor check-in/out. BOTH the minor's badge QR and the
 * guardian's badge QR must be presented; the guardian's badge must match the
 * guardianship on file for that minor.
 */
export const RecordMinorMovementSchema = z.object({
  minorQrToken: z.string().min(32).max(2048),
  guardianQrToken: z.string().min(32).max(2048),
  direction: z.enum(MINOR_MOVEMENT_DIRECTIONS),
  venueId: z.string().uuid(),
  note: z.string().trim().max(240).optional()
});
export type RecordMinorMovementInput = z.infer<typeof RecordMinorMovementSchema>;

// ============================================================================
// Wave 2 — Vendor / Stall Accreditation & Allocation
// ============================================================================

export const VENDOR_CATEGORIES = [
  'FOOD_AND_DRINK',
  'BOOKS_AND_MEDIA',
  'APPAREL',
  'CRAFTS',
  'SERVICES',
  'OTHER'
] as const;
export type VendorCategory = (typeof VENDOR_CATEGORIES)[number];

export const VENDOR_ACCREDITATION_STATUSES = [
  'PENDING',
  'ACCREDITED',
  'SUSPENDED',
  'REJECTED'
] as const;
export type VendorAccreditationStatus = (typeof VENDOR_ACCREDITATION_STATUSES)[number];

export const CreateEventVendorSchema = z.object({
  businessName: z.string().trim().min(2).max(140),
  contactName: z.string().trim().min(2).max(120),
  contactPhone: z.string().trim().min(6).max(32),
  category: z.enum(VENDOR_CATEGORIES).default('OTHER'),
  // Commission the organisation takes, in basis points (100 bps = 1%).
  commissionRateBps: z.number().int().min(0).max(10_000).default(0)
});
export type CreateEventVendorInput = z.infer<typeof CreateEventVendorSchema>;

export const AccreditVendorSchema = z.object({
  accreditationStatus: z.enum(VENDOR_ACCREDITATION_STATUSES),
  stallLabel: z.string().trim().max(60).optional(),
  // Venue the stall is allocated to; must be linked to the event.
  allocatedVenueId: z.string().uuid().optional()
});
export type AccreditVendorInput = z.infer<typeof AccreditVendorSchema>;

export const RecordVendorCommissionSchema = z.object({
  periodLabel: z.string().trim().min(1).max(60),
  grossAmountMinor: z.number().int().min(0).max(1_000_000_000_000),
  note: z.string().trim().max(200).optional()
});
export type RecordVendorCommissionInput = z.infer<typeof RecordVendorCommissionSchema>;

// ============================================================================
// Wave 2 — Live Bus GPS Tracking & Delegate ETA
// ============================================================================

/** Unauthenticated driver location ping, authorised solely by the run's driver token. */
export const RecordDriverPingSchema = z.object({
  driverToken: z.string().min(16).max(128),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  speedKph: z.number().min(0).max(300).optional()
});
export type RecordDriverPingInput = z.infer<typeof RecordDriverPingSchema>;

export interface TransportLiveRun {
  scheduleId: string;
  routeTitle: string;
  vehiclePlateOrCode: string;
  status: string;
  destinationVenueName: string;
  destinationLatitude: number | null;
  destinationLongitude: number | null;
  lastLatitude: number | null;
  lastLongitude: number | null;
  lastSpeedKph: number | null;
  lastPingAtIso: string | null;
  pingAgeSeconds: number | null;
  distanceKm: number | null;
  etaMinutes: number | null;
}

// ============================================================================
// Wave 2 — Volunteer Self-Service (shift swaps, availability, recognition)
// ============================================================================

export const RecordVolunteerAvailabilitySchema = z.object({
  unavailableFromIso: z.string().datetime(),
  unavailableToIso: z.string().datetime(),
  note: z.string().trim().max(200).optional()
});
export type RecordVolunteerAvailabilityInput = z.infer<typeof RecordVolunteerAvailabilitySchema>;

export const CreateShiftSwapRequestSchema = z.object({
  shiftId: z.string().uuid(),
  reason: z.string().trim().max(240).optional()
});
export type CreateShiftSwapRequestInput = z.infer<typeof CreateShiftSwapRequestSchema>;

export const SHIFT_SWAP_RESOLUTIONS = ['APPROVED', 'DECLINED'] as const;
export type ShiftSwapResolution = (typeof SHIFT_SWAP_RESOLUTIONS)[number];

export const ResolveShiftSwapRequestSchema = z.object({
  resolution: z.enum(SHIFT_SWAP_RESOLUTIONS),
  resolutionNote: z.string().trim().max(240).optional()
});
export type ResolveShiftSwapRequestInput = z.infer<typeof ResolveShiftSwapRequestSchema>;

export const AwardRecognitionPointsSchema = z.object({
  points: z.number().int().min(1).max(1000),
  reason: z.string().trim().max(200).optional()
});
export type AwardRecognitionPointsInput = z.infer<typeof AwardRecognitionPointsSchema>;

/**
 * Unauthenticated volunteer self-service requests. The opaque per-volunteer
 * self-service token is the sole credential; tenant/scoping is enforced inside
 * the SECURITY DEFINER functions the endpoints call.
 */
const SelfServiceTokenField = z.string().trim().min(16).max(128);

export const VolunteerSelfDashboardSchema = z.object({
  token: SelfServiceTokenField
});
export type VolunteerSelfDashboardInput = z.infer<typeof VolunteerSelfDashboardSchema>;

export const VolunteerSelfAvailabilitySchema = z.object({
  token: SelfServiceTokenField,
  eventId: z.string().uuid(),
  unavailableFromIso: z.string().datetime(),
  unavailableToIso: z.string().datetime(),
  note: z.string().trim().max(200).optional()
});
export type VolunteerSelfAvailabilityInput = z.infer<typeof VolunteerSelfAvailabilitySchema>;

export const VolunteerSelfShiftSwapSchema = z.object({
  token: SelfServiceTokenField,
  shiftId: z.string().uuid(),
  reason: z.string().trim().max(240).optional()
});
export type VolunteerSelfShiftSwapInput = z.infer<typeof VolunteerSelfShiftSwapSchema>;
