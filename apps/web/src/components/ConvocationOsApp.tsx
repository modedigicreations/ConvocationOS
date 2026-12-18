'use client';

import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { QrImage } from './QrImage';
import {
  CROWD_DENSITY_BAND_LABELS,
  DEPARTMENT_CODES,
  DEPARTMENT_LABELS,
  DEPARTMENT_STATUSES,
  DEPARTMENT_STATUS_LABELS,
  ORG_ROLES,
  SAFEGUARDING_STATUSES,
  SAFEGUARDING_STATUS_LABELS,
  VENUE_CATEGORIES,
  type CrowdDensityBand,
  type CrowdSafetyBoard,
  type DepartmentCode,
  type DepartmentStatus,
  type OfflineMutation,
  type OfflineSyncMutationReceipt,
  type TransportLiveRun
} from '@convocationos/contracts';
import {
  clearOfflineVault,
  enqueueEncryptedOfflineMutation,
  loadOfflineManifest,
  readDecryptedOfflineOutbox,
  removeSyncedMutationsFromOutbox,
  saveOfflineManifest,
  verifyQrBadgeOffline,
  type OfflineFieldManifest
} from '../lib/offlineVault';

const API_BASE = process.env.NEXT_PUBLIC_API_BASE_URL ?? 'http://127.0.0.1:4300';

type WorkspaceTabId =
  | 'command'
  | 'delegates'
  | 'volunteers'
  | 'logistics'
  | 'safeguarding'
  | 'welfare'
  | 'executive'
  | 'org';

const WORKSPACE_TABS: ReadonlyArray<{ id: WorkspaceTabId; label: string }> = [
  { id: 'command', label: 'Command Centre' },
  { id: 'delegates', label: 'Delegates & Offline QR' },
  { id: 'volunteers', label: 'Volunteers & Rosters' },
  { id: 'logistics', label: 'Accommodation & Transport' },
  { id: 'safeguarding', label: 'Safeguarding & Fleet' },
  { id: 'welfare', label: 'Welfare & Distribution' },
  { id: 'executive', label: 'Executive & Budgets' },
  { id: 'org', label: 'Permanent Org & Venues' }
];

type StepUpPurpose =
  | 'event:duplicate'
  | 'protocol:vip_accredit'
  | 'command:broadcast'
  | 'budget:approve';

interface SessionState {
  accessToken: string;
  refreshToken: string;
  organisation: {
    id: string;
    name: string;
    slug: string;
    primaryColorHex: string;
  };
  user: {
    id: string;
    fullName: string;
    email: string;
    orgRole: string;
    totpEnabled?: boolean;
    departmentMemberships: Array<{ departmentCode: DepartmentCode; departmentRole: string }>;
  };
}

function statusPillClass(status: string): string {
  if (status === 'OPERATIONAL' || status === 'APPROVED' || status === 'VERIFIED') {
    return 'pill pill-operational';
  }
  if (status === 'ATTENTION_REQUIRED' || status === 'PENDING' || status === 'ESCALATED') {
    return 'pill pill-attention';
  }
  if (status === 'CRITICAL' || status === 'REVOKED' || status === 'HIGH') {
    return 'pill pill-critical';
  }
  return 'pill pill-pending';
}

function densityPillClass(band: CrowdDensityBand): string {
  if (band === 'CRITICAL' || band === 'HIGH') return 'pill pill-critical';
  if (band === 'WATCH') return 'pill pill-attention';
  return 'pill pill-operational';
}

function formatSignedPercent(delta: number | null): string {
  if (delta === null) return '—';
  return `${delta >= 0 ? '+' : ''}${delta}%`;
}

export function ConvocationOsApp() {
  const uid = useId();
  const [entryMode, setEntryMode] = useState<'workspace' | 'public_portal'>('workspace');
  const [authTab, setAuthTab] = useState<'bootstrap' | 'login'>('bootstrap');
  const [session, setSession] = useState<SessionState | null>(null);
  const [activeTab, setActiveTab] = useState<WorkspaceTabId>('command');

  // Feedback live regions
  const [statusMessage, setStatusMessage] = useState<string>('');
  const [errorMessage, setErrorMessage] = useState<string>('');
  const [isBusy, setIsBusy] = useState<boolean>(false);

  // Offline-first PWA state
  const [browserOnline, setBrowserOnline] = useState<boolean>(true);
  const [simulatedOffline, setSimulatedOffline] = useState<boolean>(false);
  const effectiveOffline = !browserOnline || simulatedOffline;
  const [offlineManifest, setOfflineManifest] = useState<OfflineFieldManifest | null>(null);
  const [offlineOutbox, setOfflineOutbox] = useState<OfflineMutation[]>([]);
  const [lastSyncReceipts, setLastSyncReceipts] = useState<OfflineSyncMutationReceipt[]>([]);
  const [offlineScanResult, setOfflineScanResult] = useState<string>('');

  // Core loaded workspace state
  const [orgSummary, setOrgSummary] = useState<{
    name: string;
    slug: string;
    portalTagline: string;
    primaryColorHex: string;
    customPortalEnabled: boolean;
    subscriptionPlan: string;
    smsCreditsBalance: number;
    whatsappCreditsBalance: number;
    auditEventCount: number;
  } | null>(null);
  const [venues, setVenues] = useState<
    Array<{ id: string; name: string; code: string; category: string; campusName: string; capacity: number }>
  >([]);
  const [hostelRooms, setHostelRooms] = useState<
    Array<{ id: string; venueId: string; venueName: string; roomLabel: string; genderAllocation: string; bedCapacity: number }>
  >([]);
  const [events, setEvents] = useState<
    Array<{
      id: string;
      name: string;
      slug: string;
      theme: string | null;
      startDate: string;
      endDate: string;
      expectedAttendance: number;
      publicRegistrationOpen: boolean;
      badgePublicKeySpki: string;
      clonedFromEventId: string | null;
      whatsappKeyword: string | null;
    }>
  >([]);
  const [selectedEventId, setSelectedEventId] = useState<string>('');
  const [sessions, setSessions] = useState<
    Array<{ id: string; venueId: string; venueName: string; title: string; sessionDate: string; dayNumber: number; period: string }>
  >([]);
  const [commandSnapshot, setCommandSnapshot] = useState<{
    departmentStatuses: Array<{
      departmentCode: DepartmentCode;
      departmentLabel: string;
      status: DepartmentStatus;
      statusLabel: string;
      headline: string;
      activeHeadcount: number;
      openBlockersCount: number;
    }>;
    incidents: Array<{
      id: string;
      category: string;
      severity: string;
      status: string;
      title: string;
      operationalSummary: string;
      venueName: string;
    }>;
    medicalDispatchBoard: Array<{
      ticketId: string;
      severity: string;
      dispatchZoneSummary: string;
      status: string;
      venueName: string;
    }>;
    lostAndFound: Array<{
      id: string;
      itemType: string;
      itemDescription: string;
      reporterContact: string;
      status: string;
      venueName: string;
    }>;
    facilityIssues: Array<{
      id: string;
      issueType: string;
      severity: string;
      status: string;
      description: string;
      venueName: string;
    }>;
    emergencyBroadcastLogs: Array<{
      id: string;
      channel: string;
      audienceScope: string;
      recipientCount: number;
      smsCreditsUsed: number;
      whatsappCreditsUsed: number;
      messageBody: string;
    }>;
  } | null>(null);
  const [crowdSafetyBoard, setCrowdSafetyBoard] = useState<CrowdSafetyBoard | null>(null);
  // Wave 2 — safeguarding, live fleet, vendors, volunteer self-service (staff side)
  const [childSafetyOverview, setChildSafetyOverview] = useState<{
    minors: { totalRegistered: number; withGuardianship: number; currentlyOnSite: number };
    sensitiveDepartmentStaffing: {
      sensitiveDepartments: string[];
      deployedVolunteers: number;
      currentlyCleared: number;
      uncleared: number;
      byDepartment: Record<string, { total: number; cleared: number; expiredOrMissing: number }>;
    };
  } | null>(null);
  const [transportLiveMap, setTransportLiveMap] = useState<{
    generatedAtIso: string;
    runs: TransportLiveRun[];
  } | null>(null);
  const [vendors, setVendors] = useState<
    Array<{
      id: string;
      businessName: string;
      contactName: string;
      contactPhone: string;
      category: string;
      accreditationStatus: string;
      commissionRateBps: number;
      stallLabel: string | null;
      allocatedVenueName: string | null;
      grossTotalMinor: number;
      commissionTotalMinor: number;
    }>
  >([]);
  const [shiftSwaps, setShiftSwaps] = useState<
    Array<{
      id: string;
      shiftId: string;
      shiftTitle: string;
      shiftDate: string;
      status: string;
      reason: string | null;
      resolutionNote: string | null;
      volunteerName: string;
      createdAt: string;
      resolvedAt: string | null;
    }>
  >([]);
  const [whatsappInboundLog, setWhatsappInboundLog] = useState<
    Array<{
      id: string;
      intent: string;
      matched: boolean;
      replyBody: string;
      whatsappCreditsUsed: number;
      createdAt: string;
    }>
  >([]);
  const [delegates, setDelegates] = useState<
    Array<{
      id: string;
      badgeId: string | null;
      badgeCode: string;
      fullName: string;
      phone: string;
      gender: string;
      branchOrChurch: string;
      category: string;
      accreditationStatus: string;
      qrToken: string | null;
      isRevoked: boolean;
    }>
  >([]);
  const [attendanceSummary, setAttendanceSummary] = useState<{
    bySession: Array<{ sessionId: string; title: string; dayNumber: number; period: string; venueName: string; checkinCount: number }>;
    recentCheckins: Array<{ id: string; holderName: string; badgeCode: string; category: string; gateLabel: string; sourceMode: string }>;
  } | null>(null);
  const [volunteers, setVolunteers] = useState<
    Array<{
      id: string;
      fullName: string;
      phone: string;
      homeBranchOrChurch: string;
      primarySkill: string;
      preferredDepartment: string;
      verificationStatus: string;
      safeguardingStatus?: string;
      safeguardingClearedUntil?: string | null;
      selfServiceToken?: string | null;
      emergencyContact: { name: string; phone: string; relation: string } | null;
    }>
  >([]);
  const [deployments, setDeployments] = useState<
    Array<{
      deploymentId: string;
      volunteerId: string;
      fullName: string;
      departmentCode: string;
      teamName: string;
      roleTitle: string;
      isTeamLeader: boolean;
      badgeCode: string | null;
    }>
  >([]);
  const [shifts, setShifts] = useState<
    Array<{
      id: string;
      departmentCode: string;
      teamName: string;
      venueName: string;
      shiftTitle: string;
      shiftDate: string;
      requiredHeadcount: number;
      assignedCount: number;
      checkedInCount: number;
    }>
  >([]);
  const [accommodationRequests, setAccommodationRequests] = useState<
    Array<{
      id: string;
      delegateId: string;
      delegateName: string;
      branchOrChurch: string;
      priorityTier: string;
      status: string;
      roomLabel: string | null;
      hostelName: string | null;
    }>
  >([]);
  const [transportSchedules, setTransportSchedules] = useState<
    Array<{
      id: string;
      routeTitle: string;
      vehiclePlateOrCode: string;
      vehicleType: string;
      seatCapacity: number;
      manifestCount: number;
      originLabel: string;
      destinationVenueName: string;
      status: string;
    }>
  >([]);
  const [welfareInventory, setWelfareInventory] = useState<
    Array<{
      id: string;
      skuCode: string;
      itemName: string;
      category: string;
      unitLabel: string;
      initialQuantity: number;
      remainingQuantity: number;
      distributedQuantity: number;
    }>
  >([]);
  const [confidentialMedicalCases, setConfidentialMedicalCases] = useState<
    Array<{
      caseId: string;
      ticketId: string;
      severity: string;
      status: string;
      venueName: string;
      patientFullName: string;
      patientAgeGroup: string;
      clinicalTriageNotes: string;
    }>
  >([]);
  const [confidentialWelfareCases, setConfidentialWelfareCases] = useState<
    Array<{
      id: string;
      requestCategory: string;
      beneficiaryName: string;
      beneficiaryPhone: string;
      confidentialCaseNotes: string;
      approvedReliefAmountMinor: number;
    }>
  >([]);
  const [budgets, setBudgets] = useState<
    Array<{
      id: string;
      departmentCode: string;
      lineTitle: string;
      currencyCode: string;
      allocatedAmountMinor: number;
      spentApprovedMinor: number;
      remainingAmountMinor: number;
    }>
  >([]);
  const [expenditures, setExpenditures] = useState<
    Array<{
      id: string;
      budgetLineId: string;
      departmentCode: string;
      vendorOrPayee: string;
      description: string;
      amountMinor: number;
      receiptReference: string;
      approvalStatus: string;
    }>
  >([]);
  const [executiveReport, setExecutiveReport] = useState<{
    attendanceReport: {
      totalRegisteredDelegates: number;
      vipAndClergyCount: number;
      participatingBranchesCount: number;
      totalSessionCheckins: number;
      offlineSyncedCheckins: number;
    };
    volunteerPerformance: {
      deployedVolunteers: number;
      teamLeaders: number;
      fulfillmentRatePercent: number;
    };
    financialAccountability: {
      totalBudgetMinor: number;
      totalApprovedSpendMinor: number;
    };
    resourceUtilisation: {
      totalInitialUnits: number;
      totalDistributedOrAllocatedUnits: number;
      beneficiaryQrRedemptions: number;
    };
    privacyPreservingConfidentialRollups: {
      medical?: { totalCases: number; activeOpenCases: number; privacyBoundary: string };
      confidentialWelfare?: { totalRequests: number; approvedReliefAmountMinor: number; privacyBoundary: string };
    };
    auditLedgerIntegrity: {
      totalAuditEvents: number;
      chainValid: boolean;
    };
  } | null>(null);
  const [yearOverYearReport, setYearOverYearReport] = useState<{
    currentEventId: string;
    editionsInLineage: number;
    timeline: Array<{
      eventId: string;
      name: string;
      slug: string;
      startDate: string;
      endDate: string;
      isClone: boolean;
      expectedAttendance: number;
      metrics: {
        totalRegisteredDelegates: number;
        vipAndClergyCount: number;
        totalSessionCheckins: number;
        uniqueCheckedInAttendees: number;
        attendanceVsExpectedPercent: number;
        totalIncidents: number;
        resolvedIncidents: number;
        highOrCriticalIncidents: number;
        welfareRedemptions: number;
        budgetAllocatedMinor: number;
        budgetSpentApprovedMinor: number;
      };
    }>;
    comparisonToPreviousEdition: {
      previousEditionId: string;
      previousEditionName: string;
      registeredDelegatesDeltaPercent: number | null;
      uniqueAttendeesDeltaPercent: number | null;
      incidentsDeltaPercent: number | null;
      budgetSpendDeltaPercent: number | null;
    } | null;
  } | null>(null);
  const [staffList, setStaffList] = useState<
    Array<{
      id: string;
      fullName: string;
      email: string;
      orgRole: string;
      totpEnabled: boolean;
      departmentMemberships: Array<{ departmentCode: string; departmentRole: string }>;
    }>
  >([]);
  const [sops, setSops] = useState<
    Array<{ id: string; departmentCode: string; title: string; checklistItems: string[]; versionLabel: string }>
  >([]);

  // MFA Setup state
  const [totpSetupSecret, setTotpSetupSecret] = useState<string>('');
  const [totpEnabledLocal, setTotpEnabledLocal] = useState<boolean>(false);

  // Public Branded Portal state
  const [portalOrgSlug, setPortalOrgSlug] = useState<string>('grace-convocation');
  const [portalEventSlug, setPortalEventSlug] = useState<string>('holy-convocation-2026');
  const [appOrigin, setAppOrigin] = useState<string>('');
  const [portalInfo, setPortalInfo] = useState<{
    organisationName: string;
    portalTagline: string;
    primaryColorHex: string;
    event: { name: string; theme: string | null; startDate: string; endDate: string };
  } | null>(null);
  const [portalIssuedBadges, setPortalIssuedBadges] = useState<
    Array<{ badgeCode: string; fullName: string; category: string; accreditationStatus: string; qrToken: string }>
  >([]);

  // Native <dialog> refs & state
  const stepUpDialogRef = useRef<HTMLDialogElement | null>(null);
  const stepUpCallbackRef = useRef<((stepUpToken: string) => Promise<void>) | null>(null);
  const [stepUpPurpose, setStepUpPurpose] = useState<StepUpPurpose>('event:duplicate');
  const [stepUpCodeInput, setStepUpCodeInput] = useState<string>('');

  const badgeDialogRef = useRef<HTMLDialogElement | null>(null);
  const [badgePreviewDataUri, setBadgePreviewDataUri] = useState<string>('');
  const [badgePreviewTitle, setBadgePreviewTitle] = useState<string>('');

  const tabButtonRefs = useRef<Record<WorkspaceTabId, HTMLButtonElement | null>>({
    command: null,
    delegates: null,
    volunteers: null,
    logistics: null,
    safeguarding: null,
    welfare: null,
    executive: null,
    org: null
  });
  const tabPanelRefs = useRef<Record<WorkspaceTabId, HTMLDivElement | null>>({
    command: null,
    delegates: null,
    volunteers: null,
    logistics: null,
    safeguarding: null,
    welfare: null,
    executive: null,
    org: null
  });

  // Register PWA Service Worker + Online/Offline listeners
  useEffect(() => {
    if (typeof window === 'undefined') return;
    setBrowserOnline(navigator.onLine);
    setAppOrigin(window.location.origin);
    const onOnline = () => setBrowserOnline(true);
    const onOffline = () => setBrowserOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {
        // Non-fatal in dev mode
      });
    }
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  // Reset native <dialog> returnValue on close per `dialog` guide
  useEffect(() => {
    const dialogs = [stepUpDialogRef.current, badgeDialogRef.current];
    const cleanups: Array<() => void> = [];
    for (const dlg of dialogs) {
      if (!dlg) continue;
      const onClose = () => {
        dlg.returnValue = '';
      };
      dlg.addEventListener('close', onClose);
      cleanups.push(() => dlg.removeEventListener('close', onClose));
    }
    return () => cleanups.forEach((fn) => fn());
  }, []);

  // Sync hidden="until-found" tabpanels with beforematch per `tabs` guide
  useEffect(() => {
    const cleanups: Array<() => void> = [];
    for (const tab of WORKSPACE_TABS) {
      const panel = tabPanelRefs.current[tab.id];
      if (!panel) continue;
      if (activeTab === tab.id) {
        panel.removeAttribute('hidden');
      } else {
        panel.setAttribute('hidden', 'until-found');
      }
      const onBeforeMatch = () => setActiveTab(tab.id);
      panel.addEventListener('beforematch', onBeforeMatch);
      cleanups.push(() => panel.removeEventListener('beforematch', onBeforeMatch));
    }
    return () => cleanups.forEach((fn) => fn());
  }, [activeTab, session]);

  const apiFetch = useCallback(
    async <T,>(
      path: string,
      options: RequestInit & { stepUpToken?: string; skipAuth?: boolean } = {}
    ): Promise<T> => {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json'
      };
      if (!options.skipAuth && session?.accessToken) {
        headers['Authorization'] = `Bearer ${session.accessToken}`;
      }
      if (options.stepUpToken) {
        headers['x-step-up-token'] = options.stepUpToken;
      }
      const res = await fetch(`${API_BASE}${path}`, {
        ...options,
        headers: {
          ...headers,
          ...(options.headers as Record<string, string> | undefined)
        }
      });
      const data = (await res.json().catch(() => ({}))) as T & {
        message?: string | string[];
      };
      if (!res.ok) {
        const msg = Array.isArray(data.message)
          ? data.message.join('; ')
          : data.message ?? `Request failed (${res.status})`;
        throw new Error(msg);
      }
      return data;
    },
    [session?.accessToken]
  );

  const refreshEventOperationalData = useCallback(
    async (eventId: string) => {
      if (!session || !eventId) return;
      const localOutbox = await readDecryptedOfflineOutbox(eventId);
      setOfflineOutbox(localOutbox);
      const cachedManifest = await loadOfflineManifest(eventId);
      if (cachedManifest) {
        setOfflineManifest(cachedManifest);
      }
      if (effectiveOffline) return;

      const userDepts = session.user.departmentMemberships.map((m) => m.departmentCode);

      const [
        sessList,
        cmdSnap,
        crowdBoard,
        waLog,
        delList,
        attSnap,
        depList,
        shiftList,
        accList,
        transList,
        welInv,
        manifestFresh
      ] = await Promise.all([
        apiFetch<typeof sessions>(`/api/v1/events/${eventId}/sessions`),
        apiFetch<NonNullable<typeof commandSnapshot>>(`/api/v1/events/${eventId}/command-centre`),
        apiFetch<NonNullable<typeof crowdSafetyBoard>>(
          `/api/v1/events/${eventId}/command-centre/occupancy`
        ),
        apiFetch<typeof whatsappInboundLog>(`/api/v1/events/${eventId}/whatsapp/inbound-log`),
        apiFetch<typeof delegates>(`/api/v1/events/${eventId}/delegates`),
        apiFetch<NonNullable<typeof attendanceSummary>>(`/api/v1/events/${eventId}/attendance`),
        apiFetch<typeof deployments>(`/api/v1/events/${eventId}/volunteers/deployments`),
        apiFetch<typeof shifts>(`/api/v1/events/${eventId}/shifts`),
        apiFetch<typeof accommodationRequests>(`/api/v1/events/${eventId}/accommodation/requests`),
        apiFetch<typeof transportSchedules>(`/api/v1/events/${eventId}/transport/schedules`),
        apiFetch<typeof welfareInventory>(`/api/v1/events/${eventId}/welfare/inventory`),
        apiFetch<OfflineFieldManifest>(`/api/v1/events/${eventId}/offline/manifest`)
      ]);

      setSessions(sessList);
      setCommandSnapshot(cmdSnap);
      setCrowdSafetyBoard(crowdBoard);
      setWhatsappInboundLog(waLog);
      setDelegates(delList);
      setAttendanceSummary(attSnap);
      setDeployments(depList);
      setShifts(shiftList);
      setAccommodationRequests(accList);
      setTransportSchedules(transList);
      setWelfareInventory(welInv);
      setOfflineManifest(manifestFresh);
      await saveOfflineManifest(manifestFresh);

      // Wave-2 live-ops reads require command:view / volunteer:manage. They are
      // non-fatal: a department-scoped user without those permissions still gets
      // the core operational data above.
      try {
        const [childSafety, liveMap, vendorList, swapList] = await Promise.all([
          apiFetch<NonNullable<typeof childSafetyOverview>>(
            `/api/v1/events/${eventId}/child-safety/overview`
          ),
          apiFetch<NonNullable<typeof transportLiveMap>>(
            `/api/v1/events/${eventId}/transport/live-map`
          ),
          apiFetch<typeof vendors>(`/api/v1/events/${eventId}/vendors`),
          apiFetch<typeof shiftSwaps>(`/api/v1/events/${eventId}/shift-swaps`)
        ]);
        setChildSafetyOverview(childSafety);
        setTransportLiveMap(liveMap);
        setVendors(vendorList);
        setShiftSwaps(swapList);
      } catch {
        setChildSafetyOverview(null);
        setTransportLiveMap(null);
        setVendors([]);
        setShiftSwaps([]);
      }

      // Executive & Budget views (only if permitted)
      if (
        session.user.orgRole === 'ORG_OWNER' ||
        session.user.orgRole === 'ORG_ADMIN' ||
        session.user.orgRole === 'OPERATIONS_DIRECTOR' ||
        session.user.orgRole === 'EXECUTIVE_VIEWER'
      ) {
        const [budList, expList, execRep, yoy] = await Promise.all([
          apiFetch<typeof budgets>(`/api/v1/events/${eventId}/budgets`),
          apiFetch<typeof expenditures>(`/api/v1/events/${eventId}/expenditures`),
          apiFetch<NonNullable<typeof executiveReport>>(`/api/v1/events/${eventId}/executive-report`),
          apiFetch<NonNullable<typeof yearOverYearReport>>(
            `/api/v1/events/${eventId}/executive-report/year-over-year`
          )
        ]);
        setBudgets(budList);
        setExpenditures(expList);
        setExecutiveReport(execRep);
        setYearOverYearReport(yoy);
      }

      // Strictly department-isolated confidential endpoints
      if (userDepts.includes('MEDICAL')) {
        const medCases = await apiFetch<typeof confidentialMedicalCases>(
          `/api/v1/events/${eventId}/medical/cases`
        );
        setConfidentialMedicalCases(medCases);
      } else {
        setConfidentialMedicalCases([]);
      }

      if (userDepts.includes('WELFARE')) {
        const welCases = await apiFetch<typeof confidentialWelfareCases>(
          `/api/v1/events/${eventId}/welfare/confidential-requests`
        );
        setConfidentialWelfareCases(welCases);
      } else {
        setConfidentialWelfareCases([]);
      }
    },
    [apiFetch, effectiveOffline, session]
  );

  const refreshOrganisationData = useCallback(async () => {
    if (!session || effectiveOffline) return;
    const [orgData, venueList, roomList, eventList, volList, sopList, meInfo] = await Promise.all([
      apiFetch<NonNullable<typeof orgSummary>>('/api/v1/org'),
      apiFetch<typeof venues>('/api/v1/org/venues'),
      apiFetch<typeof hostelRooms>('/api/v1/org/hostel-rooms'),
      apiFetch<typeof events>('/api/v1/events'),
      apiFetch<typeof volunteers>('/api/v1/volunteers'),
      apiFetch<typeof sops>('/api/v1/org/sops'),
      apiFetch<{ totpEnabled: boolean }>('/api/v1/auth/me')
    ]);
    setOrgSummary(orgData);
    setVenues(venueList);
    setHostelRooms(roomList);
    setEvents(eventList);
    setVolunteers(volList);
    setSops(sopList);
    setTotpEnabledLocal(meInfo.totpEnabled);

    if (session.user.orgRole === 'ORG_OWNER' || session.user.orgRole === 'ORG_ADMIN') {
      const st = await apiFetch<typeof staffList>('/api/v1/auth/staff');
      setStaffList(st);
    }

    if (eventList.length > 0 && !selectedEventId) {
      setSelectedEventId(eventList[0]!.id);
    }
  }, [apiFetch, effectiveOffline, selectedEventId, session]);

  useEffect(() => {
    if (session && !effectiveOffline) {
      refreshOrganisationData().catch((err: unknown) => {
        setErrorMessage(err instanceof Error ? err.message : 'Failed to load organisation');
      });
    }
  }, [session, effectiveOffline, refreshOrganisationData]);

  useEffect(() => {
    if (session && selectedEventId) {
      refreshEventOperationalData(selectedEventId).catch((err: unknown) => {
        setErrorMessage(err instanceof Error ? err.message : 'Failed to load convention data');
      });
    }
  }, [session, selectedEventId, refreshEventOperationalData]);

  // Prompt Step-Up MFA modal <dialog>
  const requestStepUpAndRun = (
    purpose: StepUpPurpose,
    actionFn: (stepUpToken: string) => Promise<void>
  ) => {
    setErrorMessage('');
    if (!totpEnabledLocal) {
      setErrorMessage(
        'Enable TOTP MFA in the top security bar first before executing Step-Up MFA protected actions.'
      );
      return;
    }
    setStepUpPurpose(purpose);
    setStepUpCodeInput('');
    stepUpCallbackRef.current = actionFn;
    stepUpDialogRef.current?.showModal();
  };

  const handleStepUpSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setErrorMessage('');
    setIsBusy(true);
    try {
      const minted = await apiFetch<{ stepUpToken: string }>('/api/v1/auth/mfa/step-up', {
        method: 'POST',
        body: JSON.stringify({
          totpCode: stepUpCodeInput.trim(),
          purpose: stepUpPurpose
        })
      });
      stepUpDialogRef.current?.close('verified');
      if (stepUpCallbackRef.current) {
        await stepUpCallbackRef.current(minted.stepUpToken);
      }
    } catch (err: unknown) {
      setErrorMessage(err instanceof Error ? err.message : 'Step-Up MFA verification failed');
    } finally {
      setIsBusy(false);
    }
  };

  const handleSelectTab = (tabId: WorkspaceTabId) => {
    setActiveTab(tabId);
    const btn = tabButtonRefs.current[tabId];
    btn?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };

  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIdx: number | null = null;
    if (e.key === 'ArrowRight') {
      nextIdx = (index + 1) % WORKSPACE_TABS.length;
    } else if (e.key === 'ArrowLeft') {
      nextIdx = (index - 1 + WORKSPACE_TABS.length) % WORKSPACE_TABS.length;
    } else if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = WORKSPACE_TABS.length - 1;
    }
    if (nextIdx !== null) {
      e.preventDefault();
      const targetTab = WORKSPACE_TABS[nextIdx]!;
      handleSelectTab(targetTab.id);
      tabButtonRefs.current[targetTab.id]?.focus();
    }
  };

  const handleSyncOfflineOutbox = useCallback(async () => {
    if (!session || !selectedEventId || effectiveOffline) return;
    const pending = await readDecryptedOfflineOutbox(selectedEventId);
    if (pending.length === 0) {
      setStatusMessage('Offline outbox is already synchronised (0 pending mutations).');
      return;
    }
    setIsBusy(true);
    setErrorMessage('');
    try {
      const res = await apiFetch<{ receipts: OfflineSyncMutationReceipt[] }>(
        `/api/v1/events/${selectedEventId}/offline/sync`,
        {
          method: 'POST',
          body: JSON.stringify({ mutations: pending })
        }
      );
      await removeSyncedMutationsFromOutbox(res.receipts.map((r) => r.clientMutationId));
      setLastSyncReceipts(res.receipts);
      const remaining = await readDecryptedOfflineOutbox(selectedEventId);
      setOfflineOutbox(remaining);
      setStatusMessage(
        `Synchronised ${res.receipts.length} offline field mutation(s) with conflict-safe idempotency.`
      );
      await refreshEventOperationalData(selectedEventId);
    } catch (err: unknown) {
      setErrorMessage(err instanceof Error ? err.message : 'Offline batch sync failed');
    } finally {
      setIsBusy(false);
    }
  }, [apiFetch, effectiveOffline, refreshEventOperationalData, selectedEventId, session]);

  // Auto-sync queued mutations when returning online
  useEffect(() => {
    if (!effectiveOffline && session && selectedEventId && offlineOutbox.length > 0) {
      handleSyncOfflineOutbox().catch(() => {});
    }
  }, [effectiveOffline, handleSyncOfflineOutbox, offlineOutbox.length, selectedEventId, session]);

  const handlePreviewBadgeSvg = async (badgeId: string, holderName: string) => {
    if (!selectedEventId) return;
    setErrorMessage('');
    try {
      const res = await apiFetch<{ svg: string; badgeCode: string }>(
        `/api/v1/events/${selectedEventId}/badges/${badgeId}/svg`
      );
      // Safe rendering via data:image/svg+xml in <img> (never innerHTML / dangerouslySetInnerHTML)
      const safeDataUri = `data:image/svg+xml;utf8,${encodeURIComponent(res.svg)}`;
      setBadgePreviewDataUri(safeDataUri);
      setBadgePreviewTitle(`${holderName} (${res.badgeCode})`);
      badgeDialogRef.current?.showModal();
    } catch (err: unknown) {
      setErrorMessage(err instanceof Error ? err.message : 'Unable to generate printable badge');
    }
  };

  const handleLogout = async () => {
    await clearOfflineVault();
    setSession(null);
    setOrgSummary(null);
    setEvents([]);
    setSelectedEventId('');
    setOfflineOutbox([]);
    setStatusMessage('Signed out and cleared local encrypted IndexedDB offline vault.');
  };

  const userDepartments = session?.user.departmentMemberships.map((m) => m.departmentCode) ?? [];

  return (
    <div>
      <a href="#main-heading" className="skip-link visually-hidden">
        Skip to main content
      </a>

      <header className="app-header">
        <div className="brand-row">
          <div className="brand-mark" aria-hidden="true">
            C
          </div>
          <div>
            <strong>ConvocationOS</strong>
            <div className="field-hint">
              Operations &amp; Command Platform for Large Gatherings
            </div>
          </div>
        </div>

        <nav aria-label="Application mode">
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', alignItems: 'center' }}>
            <span className={effectiveOffline ? 'pill pill-attention' : 'pill pill-operational'}>
              {effectiveOffline ? 'OFFLINE FIELD MODE (IndexedDB Vault)' : 'ONLINE CONNECTED'}
            </span>
            {session && (
              <button
                type="button"
                aria-pressed={simulatedOffline}
                onClick={() => setSimulatedOffline((v) => !v)}
              >
                {simulatedOffline ? 'Reconnect Field Network' : 'Simulate Camp Offline Drop'}
              </button>
            )}
            <button
              type="button"
              className={entryMode === 'workspace' ? 'btn-primary' : ''}
              onClick={() => setEntryMode('workspace')}
            >
              Operations Workspace
            </button>
            <button
              type="button"
              className={entryMode === 'public_portal' ? 'btn-primary' : ''}
              onClick={() => setEntryMode('public_portal')}
            >
              Branded Registration Portal
            </button>
            {session && (
              <button type="button" className="btn-danger" onClick={handleLogout}>
                Sign Out
              </button>
            )}
          </div>
        </nav>
      </header>

      <main className="app-shell">
        <div role="status" aria-live="polite">
          {statusMessage && <div className="banner-status">{statusMessage}</div>}
        </div>
        <div role="alert" aria-live="assertive">
          {errorMessage && <div className="banner-error">{errorMessage}</div>}
        </div>

        {entryMode === 'public_portal' ? (
          <section className="card">
            <h1 id="main-heading" tabIndex={-1}>
              Custom-Branded Delegate &amp; Branch Registration Portal
            </h1>
            <p className="field-hint">
              Public self-service portal issuing asymmetric Ed25519-signed offline-verifiable QR
              accreditation passes for individuals and church/branch groups.
            </p>

            <form
              aria-labelledby={`${uid}-portal-lookup-h`}
              method="GET"
              action="#portal"
              onSubmit={async (e) => {
                e.preventDefault();
                setErrorMessage('');
                try {
                  const info = await apiFetch<NonNullable<typeof portalInfo>>(
                    `/api/v1/public/portal/${encodeURIComponent(portalOrgSlug)}/${encodeURIComponent(portalEventSlug)}`,
                    { skipAuth: true }
                  );
                  setPortalInfo(info);
                  setStatusMessage(`Loaded portal for ${info.event.name}`);
                } catch (err: unknown) {
                  setErrorMessage(err instanceof Error ? err.message : 'Portal lookup failed');
                }
              }}
            >
              <h2 id={`${uid}-portal-lookup-h`}>Load Convention Registration Portal</h2>
              <div className="grid-2">
                <div className="field">
                  <label htmlFor={`${uid}-p-org`}>Organisation Slug *</label>
                  <input
                    id={`${uid}-p-org`}
                    name="portalOrgSlug"
                    type="text"
                    required
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={portalOrgSlug}
                    onChange={(e) => setPortalOrgSlug(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor={`${uid}-p-ev`}>Convention Event Slug *</label>
                  <input
                    id={`${uid}-p-ev`}
                    name="portalEventSlug"
                    type="text"
                    required
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={portalEventSlug}
                    onChange={(e) => setPortalEventSlug(e.target.value)}
                  />
                </div>
              </div>
              <button type="submit" className="btn-primary">
                Open Public Registration Portal
              </button>
            </form>

            {portalInfo && (
              <div
                className="card"
                style={{
                  marginBlockStart: '1.5rem',
                  borderTop: `6px solid ${portalInfo.primaryColorHex}`
                }}
              >
                <h2>
                  {portalInfo.organisationName} — {portalInfo.event.name}
                </h2>
                <p>
                  <strong>{portalInfo.portalTagline}</strong> ({portalInfo.event.startDate} to{' '}
                  {portalInfo.event.endDate})
                </p>

                <div
                  className="card"
                  style={{
                    marginBlock: '1rem',
                    display: 'flex',
                    gap: '1rem',
                    alignItems: 'center',
                    flexWrap: 'wrap'
                  }}
                >
                  <QrImage
                    value={`${appOrigin}/r/${portalOrgSlug}/${portalEventSlug}`}
                    size={120}
                    alt="QR code linking to the public registration page"
                  />
                  <div style={{ minInlineSize: '18rem', flex: 1 }}>
                    <h3 style={{ marginBlockStart: 0 }}>Share this registration link</h3>
                    <p className="field-hint">
                      Send this to delegates or print the QR on a flyer. Anyone can self-register —
                      no login or dashboard access needed.
                    </p>
                    <div
                      style={{
                        display: 'flex',
                        gap: '0.5rem',
                        flexWrap: 'wrap',
                        alignItems: 'center'
                      }}
                    >
                      <code style={{ wordBreak: 'break-all' }}>
                        {appOrigin}/r/{portalOrgSlug}/{portalEventSlug}
                      </code>
                      <button
                        type="button"
                        onClick={() => {
                          const link = `${appOrigin}/r/${portalOrgSlug}/${portalEventSlug}`;
                          void navigator.clipboard
                            ?.writeText(link)
                            .then(() => setStatusMessage('Registration link copied to clipboard'))
                            .catch(() => setErrorMessage('Could not copy link'));
                        }}
                      >
                        Copy link
                      </button>
                    </div>
                  </div>
                </div>

                <div className="grid-2">
                  <form
                    method="POST"
                    action="#register-individual"
                    aria-labelledby={`${uid}-ind-reg-h`}
                    onSubmit={async (e) => {
                      e.preventDefault();
                      const fd = new FormData(e.currentTarget);
                      setErrorMessage('');
                      try {
                        const created = await apiFetch<{
                          badgeCode: string;
                          fullName: string;
                          category: string;
                          accreditationStatus: string;
                          qrToken: string;
                        }>(
                          `/api/v1/public/portal/${encodeURIComponent(portalOrgSlug)}/${encodeURIComponent(portalEventSlug)}/register`,
                          {
                            method: 'POST',
                            skipAuth: true,
                            body: JSON.stringify({
                              fullName: String(fd.get('fullName') ?? ''),
                              phone: String(fd.get('phone') ?? ''),
                              email: String(fd.get('email') ?? '') || undefined,
                              gender: String(fd.get('gender') ?? 'MALE'),
                              branchOrChurch: String(fd.get('branchOrChurch') ?? ''),
                              category: String(fd.get('category') ?? 'DELEGATE'),
                              requiresAccommodation: fd.get('requiresAccommodation') === 'on'
                            })
                          }
                        );
                        setPortalIssuedBadges((prev) => [created, ...prev]);
                        setStatusMessage(`Registered ${created.fullName} (${created.badgeCode})`);
                        e.currentTarget.reset();
                      } catch (err: unknown) {
                        setErrorMessage(err instanceof Error ? err.message : 'Registration failed');
                      }
                    }}
                  >
                    <h3 id={`${uid}-ind-reg-h`}>Individual Delegate Registration</h3>
                    <div className="field">
                      <label htmlFor={`${uid}-pr-name`}>Full Name *</label>
                      <input
                        id={`${uid}-pr-name`}
                        name="fullName"
                        type="text"
                        autoComplete="name"
                        required
                      />
                    </div>
                    <div className="field">
                      <label htmlFor={`${uid}-pr-phone`}>Mobile Phone *</label>
                      <input
                        id={`${uid}-pr-phone`}
                        name="phone"
                        type="tel"
                        autoComplete="tel"
                        required
                      />
                    </div>
                    <div className="field">
                      <label htmlFor={`${uid}-pr-branch`}>Branch / Local Church *</label>
                      <input id={`${uid}-pr-branch`} name="branchOrChurch" type="text" required />
                    </div>
                    <div className="grid-2">
                      <div className="field">
                        <label htmlFor={`${uid}-pr-gender`}>Gender *</label>
                        <select id={`${uid}-pr-gender`} name="gender" defaultValue="FEMALE">
                          <option value="FEMALE">Female</option>
                          <option value="MALE">Male</option>
                        </select>
                      </div>
                      <div className="field">
                        <label htmlFor={`${uid}-pr-cat`}>Pass Category *</label>
                        <select id={`${uid}-pr-cat`} name="category" defaultValue="DELEGATE">
                          <option value="DELEGATE">Delegate</option>
                          <option value="CLERGY">Officiating Clergy</option>
                          <option value="VIP">VIP (Requires Protocol Approval)</option>
                        </select>
                      </div>
                    </div>
                    <div className="checkbox-row">
                      <input
                        id={`${uid}-pr-acc`}
                        name="requiresAccommodation"
                        type="checkbox"
                      />
                      <label htmlFor={`${uid}-pr-acc`}>Request Camp Hostel Accommodation</label>
                    </div>
                    <button type="submit" className="btn-primary">
                      Complete Registration &amp; Issue QR Pass
                    </button>
                  </form>

                  <form
                    method="POST"
                    action="#register-group"
                    aria-labelledby={`${uid}-grp-reg-h`}
                    onSubmit={async (e) => {
                      e.preventDefault();
                      const fd = new FormData(e.currentTarget);
                      const branch = String(fd.get('branchOrChurch') ?? '');
                      const lines = String(fd.get('rosterLines') ?? '')
                        .split('\n')
                        .map((l) => l.trim())
                        .filter(Boolean);
                      const delegatesPayload = lines.map((line) => {
                        const [namePart, phonePart, genderPart] = line
                          .split(',')
                          .map((s) => s.trim());
                        return {
                          fullName: namePart || 'Delegate',
                          phone: phonePart || '+2348000000000',
                          gender: genderPart === 'FEMALE' ? 'FEMALE' : 'MALE',
                          branchOrChurch: branch,
                          category: 'DELEGATE',
                          requiresAccommodation: true
                        };
                      });
                      setErrorMessage('');
                      try {
                        const res = await apiFetch<{
                          groupBatchRef: string;
                          registeredCount: number;
                          delegates: typeof portalIssuedBadges;
                        }>(
                          `/api/v1/public/portal/${encodeURIComponent(portalOrgSlug)}/${encodeURIComponent(portalEventSlug)}/register-group`,
                          {
                            method: 'POST',
                            skipAuth: true,
                            body: JSON.stringify({
                              branchOrChurch: branch,
                              coordinatorName: String(fd.get('coordinatorName') ?? ''),
                              coordinatorPhone: String(fd.get('coordinatorPhone') ?? ''),
                              delegates: delegatesPayload
                            })
                          }
                        );
                        setPortalIssuedBadges((prev) => [...res.delegates, ...prev]);
                        setStatusMessage(
                          `Registered ${res.registeredCount} delegates under batch ${res.groupBatchRef}`
                        );
                        e.currentTarget.reset();
                      } catch (err: unknown) {
                        setErrorMessage(
                          err instanceof Error ? err.message : 'Group registration failed'
                        );
                      }
                    }}
                  >
                    <h3 id={`${uid}-grp-reg-h`}>Branch / Church Group Registration</h3>
                    <div className="field">
                      <label htmlFor={`${uid}-gr-branch`}>Branch or Province Name *</label>
                      <input id={`${uid}-gr-branch`} name="branchOrChurch" type="text" required />
                    </div>
                    <div className="grid-2">
                      <div className="field">
                        <label htmlFor={`${uid}-gr-coord`}>Branch Coordinator Name *</label>
                        <input id={`${uid}-gr-coord`} name="coordinatorName" type="text" required />
                      </div>
                      <div className="field">
                        <label htmlFor={`${uid}-gr-cphone`}>Coordinator Phone *</label>
                        <input
                          id={`${uid}-gr-cphone`}
                          name="coordinatorPhone"
                          type="tel"
                          required
                        />
                      </div>
                    </div>
                    <div className="field">
                      <label htmlFor={`${uid}-gr-lines`}>
                        Group Roster (One per line: Full Name, Phone, MALE/FEMALE) *
                      </label>
                      <textarea
                        id={`${uid}-gr-lines`}
                        name="rosterLines"
                        rows={4}
                        required
                        defaultValue={`Esther Okafor, +2348031112222, FEMALE\nDaniel Mensah, +2348033334444, MALE`}
                      />
                    </div>
                    <button type="submit" className="btn-primary">
                      Submit Branch Group Batch
                    </button>
                  </form>
                </div>

                {portalIssuedBadges.length > 0 && (
                  <div style={{ marginBlockStart: '1.25rem' }}>
                    <h3>Issued Ed25519 Offline-Verifiable QR Credentials</h3>
                    <ul>
                      {portalIssuedBadges.map((b) => (
                        <li key={b.badgeCode} style={{ marginBlockEnd: '0.5rem' }}>
                          <strong>{b.fullName}</strong> — <code>{b.badgeCode}</code> ({b.category} /{' '}
                          <span className={statusPillClass(b.accreditationStatus)}>
                            {b.accreditationStatus}
                          </span>
                          ) — Signed QR Token: <code>{b.qrToken.slice(0, 44)}…</code>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </section>
        ) : !session ? (
          <section className="card" style={{ maxInlineSize: '42rem', marginInline: 'auto' }}>
            <a href="/" className="back-link">
              <span aria-hidden="true">←</span> Back to home
            </a>
            <h1 id="main-heading" tabIndex={-1}>
              ConvocationOS Permanent Organisational Account
            </h1>
            <div style={{ display: 'flex', gap: '0.5rem', marginBlockEnd: '1.25rem' }}>
              <button
                type="button"
                className={authTab === 'bootstrap' ? 'btn-primary' : ''}
                onClick={() => setAuthTab('bootstrap')}
              >
                Create Permanent Ministry Account
              </button>
              <button
                type="button"
                className={authTab === 'login' ? 'btn-primary' : ''}
                onClick={() => setAuthTab('login')}
              >
                Staff &amp; Leadership Sign In
              </button>
            </div>

            {authTab === 'bootstrap' ? (
              <form
                method="POST"
                action="#bootstrap"
                aria-labelledby={`${uid}-boot-h`}
                onSubmit={async (e) => {
                  e.preventDefault();
                  const fd = new FormData(e.currentTarget);
                  setErrorMessage('');
                  setIsBusy(true);
                  try {
                    const created = await apiFetch<SessionState>('/api/v1/auth/bootstrap', {
                      method: 'POST',
                      skipAuth: true,
                      body: JSON.stringify({
                        organisationName: String(fd.get('organisationName') ?? ''),
                        organisationSlug: String(fd.get('organisationSlug') ?? ''),
                        primaryColorHex: String(fd.get('primaryColorHex') ?? '#0f766e'),
                        ownerFullName: String(fd.get('ownerFullName') ?? ''),
                        ownerEmail: String(fd.get('ownerEmail') ?? ''),
                        ownerPassword: String(fd.get('ownerPassword') ?? '')
                      })
                    });
                    setSession(created);
                    setPortalOrgSlug(created.organisation.slug);
                    setStatusMessage(
                      `Bootstrapped permanent organisation "${created.organisation.name}" with all 9 standing departments.`
                    );
                  } catch (err: unknown) {
                    setErrorMessage(err instanceof Error ? err.message : 'Bootstrap failed');
                  } finally {
                    setIsBusy(false);
                  }
                }}
              >
                <h2 id={`${uid}-boot-h`}>Provision Permanent Ministry / Event Organisation</h2>
                <div className="field">
                  <label htmlFor={`${uid}-b-org`}>Organisation / Ministry Name *</label>
                  <input
                    id={`${uid}-b-org`}
                    name="organisationName"
                    type="text"
                    required
                    defaultValue="Grace Tabernacle International Missions"
                  />
                </div>
                <div className="grid-2">
                  <div className="field">
                    <label htmlFor={`${uid}-b-slug`}>Permanent Portal Slug *</label>
                    <input
                      id={`${uid}-b-slug`}
                      name="organisationSlug"
                      type="text"
                      required
                      autoCorrect="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      defaultValue="grace-convocation"
                    />
                  </div>
                  <div className="field">
                    <label htmlFor={`${uid}-b-color`}>Brand Accent Hex *</label>
                    <input
                      id={`${uid}-b-color`}
                      name="primaryColorHex"
                      type="text"
                      required
                      defaultValue="#0f766e"
                    />
                  </div>
                </div>
                <div className="field">
                  <label htmlFor={`${uid}-b-owner`}>Executive Owner Full Name *</label>
                  <input
                    id={`${uid}-b-owner`}
                    name="ownerFullName"
                    type="text"
                    autoComplete="name"
                    required
                    defaultValue="Pastor Chinedu Eze"
                  />
                </div>
                <div className="field">
                  <label htmlFor={`${uid}-b-email`}>Work Email *</label>
                  <input
                    id={`${uid}-b-email`}
                    name="ownerEmail"
                    type="email"
                    autoComplete="username"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    required
                    defaultValue="director@gracetabernacle.org"
                  />
                </div>
                <div className="field">
                  <label htmlFor={`${uid}-b-pass`}>Master Password (12+ characters) *</label>
                  <span id={`${uid}-b-pass-hint`} className="field-hint">
                    Minimum 12 characters; hashed with memory-hard scrypt.
                  </span>
                  <input
                    id={`${uid}-b-pass`}
                    name="ownerPassword"
                    type="password"
                    autoComplete="new-password"
                    minLength={12}
                    aria-describedby={`${uid}-b-pass-hint`}
                    required
                    defaultValue="ConvocationOS#2026!"
                  />
                </div>
                <button type="submit" className="btn-primary" disabled={isBusy}>
                  Provision Permanent Account
                </button>
              </form>
            ) : (
              <form
                method="POST"
                action="#login"
                aria-labelledby={`${uid}-login-h`}
                onSubmit={async (e) => {
                  e.preventDefault();
                  const fd = new FormData(e.currentTarget);
                  const totpRaw = String(fd.get('totpCode') ?? '').trim();
                  setErrorMessage('');
                  setIsBusy(true);
                  try {
                    const loggedIn = await apiFetch<SessionState>('/api/v1/auth/login', {
                      method: 'POST',
                      skipAuth: true,
                      body: JSON.stringify({
                        organisationSlug: String(fd.get('organisationSlug') ?? ''),
                        email: String(fd.get('email') ?? ''),
                        password: String(fd.get('password') ?? ''),
                        totpCode: totpRaw || undefined
                      })
                    });
                    setSession(loggedIn);
                    setStatusMessage(`Signed in as ${loggedIn.user.fullName}`);
                  } catch (err: unknown) {
                    setErrorMessage(err instanceof Error ? err.message : 'Sign-in failed');
                  } finally {
                    setIsBusy(false);
                  }
                }}
              >
                <h2 id={`${uid}-login-h`}>Sign In to Department or Command Workspace</h2>
                <div className="field">
                  <label htmlFor={`${uid}-l-slug`}>Organisation Slug *</label>
                  <input
                    id={`${uid}-l-slug`}
                    name="organisationSlug"
                    type="text"
                    required
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    defaultValue="grace-convocation"
                  />
                </div>
                <div className="field">
                  <label htmlFor={`${uid}-l-email`}>Email *</label>
                  <input
                    id={`${uid}-l-email`}
                    name="email"
                    type="email"
                    autoComplete="username"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    required
                  />
                </div>
                <div className="field">
                  <label htmlFor={`${uid}-l-pass`}>Password *</label>
                  <input
                    id={`${uid}-l-pass`}
                    name="password"
                    type="password"
                    autoComplete="current-password"
                    required
                  />
                </div>
                <div className="field">
                  <label htmlFor={`${uid}-l-totp`}>6-Digit TOTP MFA Code (if enabled)</label>
                  <input
                    id={`${uid}-l-totp`}
                    name="totpCode"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    autoCorrect="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    pattern="\d{6}"
                    maxLength={6}
                  />
                </div>
                <button type="submit" className="btn-primary" disabled={isBusy}>
                  Sign In
                </button>
              </form>
            )}
          </section>
        ) : (
          <>
            {/* Top Workspace Context & Security Bar */}
            <section className="card" style={{ marginBlockEnd: '1.25rem' }}>
              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  justifyContent: 'space-between',
                  gap: '1rem',
                  alignItems: 'center'
                }}
              >
                <div>
                  <h1 id="main-heading" tabIndex={-1} style={{ margin: 0 }}>
                    {orgSummary?.name ?? session.organisation.name}
                  </h1>
                  <div className="field-hint">
                    Signed in: <strong>{session.user.fullName}</strong> ({session.user.orgRole}) |
                    Departments:{' '}
                    <strong>
                      {userDepartments.length > 0 ? userDepartments.join(', ') : 'Executive / Org-Wide'}
                    </strong>{' '}
                    | SMS Credits: <strong>{orgSummary?.smsCreditsBalance ?? 0}</strong> | WhatsApp
                    Credits: <strong>{orgSummary?.whatsappCreditsBalance ?? 0}</strong>
                  </div>
                </div>

                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.625rem', alignItems: 'center' }}>
                  <span className={totpEnabledLocal ? 'pill pill-operational' : 'pill pill-attention'}>
                    {totpEnabledLocal ? 'TOTP MFA Active' : 'TOTP MFA Not Configured'}
                  </span>
                  {!totpEnabledLocal && !totpSetupSecret && (
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          const res = await apiFetch<{ secretBase32: string }>(
                            '/api/v1/auth/mfa/setup',
                            { method: 'POST', body: '{}' }
                          );
                          setTotpSetupSecret(res.secretBase32);
                        } catch (err: unknown) {
                          setErrorMessage(err instanceof Error ? err.message : 'MFA setup failed');
                        }
                      }}
                    >
                      Configure TOTP MFA
                    </button>
                  )}
                  <label htmlFor={`${uid}-ev-picker`} className="visually-hidden">
                    Active Convention Project
                  </label>
                  <select
                    id={`${uid}-ev-picker`}
                    name="selectedEventId"
                    value={selectedEventId}
                    onChange={(e) => setSelectedEventId(e.target.value)}
                  >
                    {events.length === 0 && <option value="">No convention created yet</option>}
                    {events.map((ev) => (
                      <option key={ev.id} value={ev.id}>
                        {ev.name} ({ev.startDate})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {totpSetupSecret && !totpEnabledLocal && (
                <form
                  method="POST"
                  action="#enable-totp"
                  style={{ marginBlockStart: '1rem', display: 'flex', flexWrap: 'wrap', gap: '0.75rem', alignItems: 'flex-end' }}
                  onSubmit={async (e) => {
                    e.preventDefault();
                    const fd = new FormData(e.currentTarget);
                    try {
                      await apiFetch('/api/v1/auth/mfa/enable', {
                        method: 'POST',
                        body: JSON.stringify({ totpCode: String(fd.get('totpCode') ?? '') })
                      });
                      setTotpEnabledLocal(true);
                      setTotpSetupSecret('');
                      setStatusMessage('TOTP MFA enabled for Step-Up approvals.');
                    } catch (err: unknown) {
                      setErrorMessage(err instanceof Error ? err.message : 'Invalid TOTP code');
                    }
                  }}
                >
                  <div className="field" style={{ marginBlockEnd: 0 }}>
                    <label htmlFor={`${uid}-totp-verify`}>
                      Authenticator Base32 Secret: <code>{totpSetupSecret}</code> — Enter 6-digit
                      Code *
                    </label>
                    <input
                      id={`${uid}-totp-verify`}
                      name="totpCode"
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      pattern="\d{6}"
                      maxLength={6}
                      required
                    />
                  </div>
                  <button type="submit" className="btn-primary">
                    Activate TOTP MFA
                  </button>
                </form>
              )}
            </section>

            {/* Single-Row Scrollable Accessible Tablist */}
            <div
              role="tablist"
              aria-label="ConvocationOS operational pillars"
              className="tablist-scroller"
            >
              {WORKSPACE_TABS.map((tab, idx) => {
                const selected = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    ref={(el) => {
                      tabButtonRefs.current[tab.id] = el;
                    }}
                    type="button"
                    role="tab"
                    id={`${uid}-tab-${tab.id}`}
                    aria-selected={selected}
                    tabIndex={selected ? 0 : -1}
                    onClick={() => handleSelectTab(tab.id)}
                    onKeyDown={(e) => handleTabKeyDown(e, idx)}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>

            <div className="tabpanels-host">
              {/* TAB 1: CONVENTION COMMAND CENTRE */}
              <div
                ref={(el) => {
                  tabPanelRefs.current.command = el;
                }}
                role="tabpanel"
                aria-labelledby={`${uid}-tab-command`}
              >
                <div className="tabpanel-inner">
                  {!selectedEventId ? (
                    <div className="card">
                      <h2>Create Your First Convention Project</h2>
                      <p>
                        Open the <strong>Permanent Org &amp; Venues</strong> tab to register camp
                        venues and launch a convention project.
                      </p>
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
                      <div className="card">
                        <h2>Convention Command Centre — Department Status</h2>
                        <div className="grid-3">
                          {(commandSnapshot?.departmentStatuses ?? []).map((ds) => (
                            <div key={ds.departmentCode} className="card">
                              <div
                                style={{
                                  display: 'flex',
                                  justifyContent: 'space-between',
                                  alignItems: 'center',
                                  gap: '0.5rem'
                                }}
                              >
                                <strong>{ds.departmentLabel}</strong>
                                <span className={statusPillClass(ds.status)}>{ds.statusLabel}</span>
                              </div>
                              <p style={{ marginBlock: '0.5rem', fontSize: '0.9375rem' }}>
                                {ds.headline}
                              </p>
                              <div className="field-hint">
                                Active Workforce: {ds.activeHeadcount} | Open Blockers:{' '}
                                {ds.openBlockersCount}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>

                      <div className="grid-2">
                        <form
                          className="card"
                          method="POST"
                          action="#dept-status"
                          aria-labelledby={`${uid}-ds-form-h`}
                          onSubmit={async (e) => {
                            e.preventDefault();
                            const fd = new FormData(e.currentTarget);
                            try {
                              await apiFetch(
                                `/api/v1/events/${selectedEventId}/command-centre/department-status`,
                                {
                                  method: 'PUT',
                                  body: JSON.stringify({
                                    departmentCode: String(fd.get('departmentCode')),
                                    status: String(fd.get('status')),
                                    headline: String(fd.get('headline')),
                                    activeHeadcount: Number(fd.get('activeHeadcount') || 0),
                                    openBlockersCount: Number(fd.get('openBlockersCount') || 0)
                                  })
                                }
                              );
                              setStatusMessage('Department readiness status updated.');
                              await refreshEventOperationalData(selectedEventId);
                            } catch (err: unknown) {
                              setErrorMessage(
                                err instanceof Error ? err.message : 'Status update failed'
                              );
                            }
                          }}
                        >
                          <h3 id={`${uid}-ds-form-h`}>Post Departmental Status Report</h3>
                          <div className="grid-2">
                            <div className="field">
                              <label htmlFor={`${uid}-ds-dept`}>Department *</label>
                              <select id={`${uid}-ds-dept`} name="departmentCode">
                                {DEPARTMENT_CODES.map((c) => (
                                  <option key={c} value={c}>
                                    {DEPARTMENT_LABELS[c]}
                                  </option>
                                ))}
                              </select>
                            </div>
                            <div className="field">
                              <label htmlFor={`${uid}-ds-stat`}>Operational Status *</label>
                              <select id={`${uid}-ds-stat`} name="status">
                                {DEPARTMENT_STATUSES.map((s) => (
                                  <option key={s} value={s}>
                                    {DEPARTMENT_STATUS_LABELS[s]}
                                  </option>
                                ))}
                              </select>
                            </div>
                          </div>
                          <div className="field">
                            <label htmlFor={`${uid}-ds-head`}>Operational Headline *</label>
                            <input
                              id={`${uid}-ds-head`}
                              name="headline"
                              type="text"
                              required
                              defaultValue="All gates and field teams deployed smoothly"
                            />
                          </div>
                          <div className="grid-2">
                            <div className="field">
                              <label htmlFor={`${uid}-ds-hc`}>Active Headcount</label>
                              <input
                                id={`${uid}-ds-hc`}
                                name="activeHeadcount"
                                type="number"
                                min={0}
                                defaultValue={45}
                              />
                            </div>
                            <div className="field">
                              <label htmlFor={`${uid}-ds-bl`}>Open Blockers</label>
                              <input
                                id={`${uid}-ds-bl`}
                                name="openBlockersCount"
                                type="number"
                                min={0}
                                defaultValue={0}
                              />
                            </div>
                          </div>
                          <button type="submit" className="btn-primary">
                            Publish Department Status
                          </button>
                        </form>

                        <form
                          className="card"
                          method="POST"
                          action="#incident"
                          aria-labelledby={`${uid}-inc-h`}
                          onSubmit={async (e) => {
                            e.preventDefault();
                            const fd = new FormData(e.currentTarget);
                            const payload = {
                              category: String(fd.get('category')) as
                                | 'CROWD_SAFETY'
                                | 'SECURITY'
                                | 'POWER_UTILITY'
                                | 'TRAFFIC'
                                | 'CHILD_SAFETY'
                                | 'OTHER',
                              severity: String(fd.get('severity')) as
                                | 'LOW'
                                | 'MEDIUM'
                                | 'HIGH'
                                | 'CRITICAL',
                              venueId: String(fd.get('venueId')),
                              title: String(fd.get('title')),
                              operationalSummary: String(fd.get('operationalSummary'))
                            };
                            try {
                              if (effectiveOffline) {
                                const mut: OfflineMutation = {
                                  clientMutationId: crypto.randomUUID(),
                                  mutationType: 'FIELD_INCIDENT_LOG',
                                  deviceLabel: 'Command-Field-PWA',
                                  clientRecordedAt: new Date().toISOString(),
                                  ...payload
                                };
                                await enqueueEncryptedOfflineMutation(selectedEventId, mut);
                                setOfflineOutbox(await readDecryptedOfflineOutbox(selectedEventId));
                                setStatusMessage('Incident encrypted and queued in Offline Vault.');
                              } else {
                                await apiFetch(`/api/v1/events/${selectedEventId}/incidents`, {
                                  method: 'POST',
                                  body: JSON.stringify(payload)
                                });
                                setStatusMessage('Incident logged to Command Centre.');
                                await refreshEventOperationalData(selectedEventId);
                              }
                            } catch (err: unknown) {
                              setErrorMessage(
                                err instanceof Error ? err.message : 'Incident log failed'
                              );
                            }
                          }}
                        >
                          <h3 id={`${uid}-inc-h`}>
                            Report Incident / Escalation ({effectiveOffline ? 'Offline Queue' : 'Live'})
                          </h3>
                          <div className="grid-2">
                            <div className="field">
                              <label htmlFor={`${uid}-inc-cat`}>Category *</label>
                              <select id={`${uid}-inc-cat`} name="category">
                                <option value="CROWD_SAFETY">Crowd Safety</option>
                                <option value="POWER_UTILITY">Power / Generator</option>
                                <option value="TRAFFIC">Traffic &amp; Transit</option>
                                <option value="SECURITY">Security</option>
                                <option value="CHILD_SAFETY">Child Safety</option>
                              </select>
                            </div>
                            <div className="field">
                              <label htmlFor={`${uid}-inc-sev`}>Severity *</label>
                              <select id={`${uid}-inc-sev`} name="severity" defaultValue="HIGH">
                                <option value="LOW">Low</option>
                                <option value="MEDIUM">Medium</option>
                                <option value="HIGH">High</option>
                                <option value="CRITICAL">Critical</option>
                              </select>
                            </div>
                          </div>
                          <div className="field">
                            <label htmlFor={`${uid}-inc-ven`}>Venue *</label>
                            <select id={`${uid}-inc-ven`} name="venueId" required>
                              {venues.map((v) => (
                                <option key={v.id} value={v.id}>
                                  {v.name} ({v.code})
                                </option>
                              ))}
                            </select>
                          </div>
                          <div className="field">
                            <label htmlFor={`${uid}-inc-title`}>Incident Headline *</label>
                            <input id={`${uid}-inc-title`} name="title" type="text" required />
                          </div>
                          <div className="field">
                            <label htmlFor={`${uid}-inc-sum`}>Operational Summary *</label>
                            <textarea
                              id={`${uid}-inc-sum`}
                              name="operationalSummary"
                              rows={2}
                              required
                            />
                          </div>
                          <button type="submit" className="btn-primary">
                            Submit Incident Report
                          </button>
                        </form>
                      </div>

                      <div className="grid-2">
                        <div className="card">
                          <h3>Sanitized Medical Dispatch Board (Zero Patient PII)</h3>
                          <p className="field-hint">
                            Command Centre sees dispatch zones &amp; severity only. Clinical patient
                            records remain encrypted &amp; PostgreSQL RLS-locked to MEDICAL staff.
                          </p>
                          <ul>
                            {(commandSnapshot?.medicalDispatchBoard ?? []).map((m) => (
                              <li key={m.ticketId}>
                                <span className={statusPillClass(m.severity)}>{m.severity}</span>{' '}
                                <strong>{m.venueName}</strong> — {m.dispatchZoneSummary} ({m.status})
                              </li>
                            ))}
                            {(commandSnapshot?.medicalDispatchBoard ?? []).length === 0 && (
                              <li>No active medical dispatches.</li>
                            )}
                          </ul>

                          {userDepartments.includes('MEDICAL') && (
                            <form
                              method="POST"
                              action="#medical-case"
                              aria-labelledby={`${uid}-med-form-h`}
                              style={{ marginBlockStart: '1rem', borderBlockStart: '1px solid var(--border)', paddingBlockStart: '1rem' }}
                              onSubmit={async (e) => {
                                e.preventDefault();
                                const fd = new FormData(e.currentTarget);
                                try {
                                  await apiFetch(`/api/v1/events/${selectedEventId}/medical/cases`, {
                                    method: 'POST',
                                    body: JSON.stringify({
                                      venueId: String(fd.get('venueId')),
                                      severity: String(fd.get('severity')),
                                      dispatchZoneSummary: String(fd.get('dispatchZoneSummary')),
                                      patientFullName: String(fd.get('patientFullName')),
                                      patientAgeGroup: String(fd.get('patientAgeGroup')),
                                      clinicalTriageNotes: String(fd.get('clinicalTriageNotes'))
                                    })
                                  });
                                  setStatusMessage(
                                    'Confidential Medical triage record encrypted & dispatch ticket posted.'
                                  );
                                  e.currentTarget.reset();
                                  await refreshEventOperationalData(selectedEventId);
                                } catch (err: unknown) {
                                  setErrorMessage(
                                    err instanceof Error ? err.message : 'Medical intake failed'
                                  );
                                }
                              }}
                            >
                              <h4 id={`${uid}-med-form-h`}>
                                MEDICAL Dept Workspace — Confidential Clinical Triage
                              </h4>
                              <div className="grid-2">
                                <div className="field">
                                  <label htmlFor={`${uid}-med-ven`}>Venue *</label>
                                  <select id={`${uid}-med-ven`} name="venueId" required>
                                    {venues.map((v) => (
                                      <option key={v.id} value={v.id}>
                                        {v.name}
                                      </option>
                                    ))}
                                  </select>
                                </div>
                                <div className="field">
                                  <label htmlFor={`${uid}-med-sev`}>Severity *</label>
                                  <select id={`${uid}-med-sev`} name="severity">
                                    <option value="MEDIUM">Medium</option>
                                    <option value="HIGH">High</option>
                                    <option value="CRITICAL">Critical</option>
                                  </select>
                                </div>
                              </div>
                              <div className="field">
                                <label htmlFor={`${uid}-med-zone`}>
                                  Non-PII Dispatch Zone Summary (Visible to Command) *
                                </label>
                                <input
                                  id={`${uid}-med-zone`}
                                  name="dispatchZoneSummary"
                                  type="text"
                                  required
                                  placeholder="Main Auditorium East Wing Bay 4"
                                />
                              </div>
                              <div className="grid-2">
                                <div className="field">
                                  <label htmlFor={`${uid}-med-pat`}>
                                    Patient Name (Encrypted MEDICAL-Only) *
                                  </label>
                                  <input id={`${uid}-med-pat`} name="patientFullName" type="text" required />
                                </div>
                                <div className="field">
                                  <label htmlFor={`${uid}-med-age`}>Age Group *</label>
                                  <select id={`${uid}-med-age`} name="patientAgeGroup">
                                    <option value="ADULT">Adult</option>
                                    <option value="SENIOR">Senior</option>
                                    <option value="YOUTH">Youth</option>
                                    <option value="CHILD">Child</option>
                                  </select>
                                </div>
                              </div>
                              <div className="field">
                                <label htmlFor={`${uid}-med-notes`}>
                                  Clinical Triage Notes (AES-256-GCM MEDICAL AAD) *
                                </label>
                                <textarea
                                  id={`${uid}-med-notes`}
                                  name="clinicalTriageNotes"
                                  rows={2}
                                  required
                                />
                              </div>
                              <button type="submit" className="btn-primary">
                                Record Confidential Medical Case
                              </button>
                            </form>
                          )}
                        </div>

                        <form
                          className="card"
                          method="POST"
                          action="#broadcast"
                          aria-labelledby={`${uid}-bc-h`}
                          onSubmit={(e) => {
                            e.preventDefault();
                            const fd = new FormData(e.currentTarget);
                            const payload = {
                              channel: String(fd.get('channel')),
                              audienceScope: String(fd.get('audienceScope')),
                              recipientCount: Number(fd.get('recipientCount') || 10),
                              messageBody: String(fd.get('messageBody'))
                            };
                            requestStepUpAndRun('command:broadcast', async (stepUpToken) => {
                              await apiFetch(
                                `/api/v1/events/${selectedEventId}/emergency-broadcasts`,
                                {
                                  method: 'POST',
                                  stepUpToken,
                                  body: JSON.stringify(payload)
                                }
                              );
                              setStatusMessage('Emergency communication dispatched & logged.');
                              await refreshOrganisationData();
                              await refreshEventOperationalData(selectedEventId);
                            });
                          }}
                        >
                          <h3 id={`${uid}-bc-h`}>
                            Emergency Communication Broadcast (Step-Up MFA Metered)
                          </h3>
                          <div className="grid-2">
                            <div className="field">
                              <label htmlFor={`${uid}-bc-ch`}>Channel *</label>
                              <select id={`${uid}-bc-ch`} name="channel">
                                <option value="SMS">Metered SMS</option>
                                <option value="WHATSAPP">Metered WhatsApp</option>
                                <option value="COMMAND_RADIO_LOG">Command Radio Log (0 credits)</option>
                              </select>
                            </div>
                            <div className="field">
                              <label htmlFor={`${uid}-bc-aud`}>Target Audience *</label>
                              <select id={`${uid}-bc-aud`} name="audienceScope">
                                <option value="ALL_TEAM_LEADERS">All Team Leaders</option>
                                <option value="MEDICAL_AND_SECURITY">Medical &amp; Security</option>
                                <option value="TRANSPORT_DRIVERS">Transport Drivers</option>
                                <option value="ALL_REGISTERED_DELEGATES">All Registered Delegates</option>
                              </select>
                            </div>
                          </div>
                          <div className="field">
                            <label htmlFor={`${uid}-bc-cnt`}>Recipient Count *</label>
                            <input
                              id={`${uid}-bc-cnt`}
                              name="recipientCount"
                              type="number"
                              min={1}
                              defaultValue={50}
                              required
                            />
                          </div>
                          <div className="field">
                            <label htmlFor={`${uid}-bc-msg`}>Directive Message *</label>
                            <textarea id={`${uid}-bc-msg`} name="messageBody" rows={2} required />
                          </div>
                          <button type="submit" className="btn-primary">
                            Verify Step-Up MFA &amp; Dispatch Broadcast
                          </button>
                        </form>
                      </div>

                      <div className="card">
                        <h2>Live Crowd-Density &amp; Capacity Safety Board</h2>
                        <p className="field-hint">
                          Live venue occupancy from active-session check-ins. The most-at-risk
                          venues are listed first so Command can redirect flow before a crush risk
                          develops.
                        </p>
                        {crowdSafetyBoard && crowdSafetyBoard.venues.length > 0 ? (
                          <>
                            <div className="grid-3" style={{ marginBlockEnd: '1rem' }}>
                              <div className="card">
                                <div className="field-hint">Overall Occupancy</div>
                                <div className="kpi-value">
                                  {crowdSafetyBoard.overallUtilizationPercent}%
                                </div>
                                <div className="field-hint">
                                  {crowdSafetyBoard.totalLiveOccupancy} live /{' '}
                                  {crowdSafetyBoard.totalCapacity} capacity
                                </div>
                              </div>
                              <div className="card">
                                <div className="field-hint">Highest Venue Band</div>
                                <div className="kpi-value">
                                  <span className={densityPillClass(crowdSafetyBoard.highestBand)}>
                                    {CROWD_DENSITY_BAND_LABELS[crowdSafetyBoard.highestBand]}
                                  </span>
                                </div>
                              </div>
                              <div className="card">
                                <div className="field-hint">Venues at High / Critical</div>
                                <div className="kpi-value">
                                  {crowdSafetyBoard.venuesInHighOrCriticalCount}
                                </div>
                                <div className="field-hint">
                                  {crowdSafetyBoard.venuesInCriticalCount} at/over capacity
                                </div>
                              </div>
                            </div>
                            <div
                              tabIndex={0}
                              role="region"
                              aria-label="Per-venue live occupancy"
                              className="table-wrapper"
                            >
                              <table
                                style={
                                  {
                                    '--label-2': '"Band"',
                                    '--label-3': '"Utilisation"',
                                    '--label-4': '"Live / Capacity"',
                                    '--label-5': '"Active Sessions"'
                                  } as React.CSSProperties
                                }
                              >
                                <caption>Per-Venue Live Occupancy (most-at-risk first)</caption>
                                <thead>
                                  <tr>
                                    <th scope="col">Venue</th>
                                    <th scope="col">Band</th>
                                    <th scope="col">Utilisation</th>
                                    <th scope="col">Live / Capacity</th>
                                    <th scope="col">Active Sessions</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {crowdSafetyBoard.venues.map((v) => (
                                    <tr key={v.venueId}>
                                      <th scope="row">
                                        {v.venueName} (<code>{v.venueCode}</code>)
                                      </th>
                                      <td>
                                        <span className={densityPillClass(v.densityBand)}>
                                          {CROWD_DENSITY_BAND_LABELS[v.densityBand]}
                                        </span>
                                      </td>
                                      <td>{v.utilizationPercent}%</td>
                                      <td>
                                        {v.liveOccupancy} / {v.capacity}
                                      </td>
                                      <td>{v.activeSessionCount}</td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          </>
                        ) : (
                          <p>
                            No venues linked to this convention yet, or no sessions are in progress
                            right now.
                          </p>
                        )}
                      </div>

                      <div className="card">
                        <h2>WhatsApp Self-Service Desk</h2>
                        <p className="field-hint">
                          Delegates text this convention&apos;s keyword to the shared WhatsApp line
                          for room, bus, schedule and lost-item help. Senders are matched by a
                          tenant-scoped phone blind index — no plaintext phone numbers are stored or
                          queried.
                        </p>
                        {(() => {
                          const selectedEvent = events.find((e) => e.id === selectedEventId);
                          return selectedEvent?.whatsappKeyword ? (
                            <p>
                              Event keyword:{' '}
                              <code style={{ fontSize: '1rem', fontWeight: 700 }}>
                                {selectedEvent.whatsappKeyword}
                              </code>{' '}
                              <span className="field-hint">
                                (delegates start their message with this word)
                              </span>
                            </p>
                          ) : null;
                        })()}
                        {whatsappInboundLog.length > 0 ? (
                          <div
                            tabIndex={0}
                            role="region"
                            aria-label="Recent inbound WhatsApp interactions"
                            className="table-wrapper"
                          >
                            <table
                              style={
                                {
                                  '--label-2': '"Matched"',
                                  '--label-3': '"Reply Sent"',
                                  '--label-4': '"Credits"'
                                } as React.CSSProperties
                              }
                            >
                              <caption>Recent Inbound WhatsApp Interactions</caption>
                              <thead>
                                <tr>
                                  <th scope="col">Intent</th>
                                  <th scope="col">Matched</th>
                                  <th scope="col">Reply Sent</th>
                                  <th scope="col">Credits</th>
                                </tr>
                              </thead>
                              <tbody>
                                {whatsappInboundLog.map((m) => (
                                  <tr key={m.id}>
                                    <th scope="row">{m.intent}</th>
                                    <td>
                                      <span
                                        className={
                                          m.matched ? 'pill pill-operational' : 'pill pill-pending'
                                        }
                                      >
                                        {m.matched ? 'Delegate matched' : 'No match'}
                                      </span>
                                    </td>
                                    <td>{m.replyBody}</td>
                                    <td>{m.whatsappCreditsUsed}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        ) : (
                          <p>No inbound WhatsApp messages yet for this convention.</p>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* TAB 2: DELEGATES, QR BADGES & OFFLINE SCANNER */}
              <div
                ref={(el) => {
                  tabPanelRefs.current.delegates = el;
                }}
                role="tabpanel"
                aria-labelledby={`${uid}-tab-delegates`}
              >
                <div className="tabpanel-inner">
                  <div className="grid-2" style={{ marginBlockEnd: '1.25rem' }}>
                    <form
                      className="card"
                      method="POST"
                      action="#scan-qr"
                      aria-labelledby={`${uid}-scan-h`}
                      onSubmit={async (e) => {
                        e.preventDefault();
                        if (!selectedEventId) return;
                        const fd = new FormData(e.currentTarget);
                        const qrToken = String(fd.get('qrToken') ?? '').trim();
                        const sessionId = String(fd.get('sessionId') ?? '');
                        const venueId = String(fd.get('venueId') ?? '');
                        const gateLabel = String(fd.get('gateLabel') ?? 'NORTH-GATE');

                        setOfflineScanResult('');
                        setErrorMessage('');

                        if (offlineManifest) {
                          const localVerify = await verifyQrBadgeOffline(qrToken, offlineManifest);
                          if (!localVerify.valid) {
                            setErrorMessage(`Offline Ed25519 Verify Blocked: ${localVerify.reason}`);
                            return;
                          }
                          setOfflineScanResult(
                            `Ed25519 Verified (${localVerify.verifiedCryptographically ? 'SubtleCrypto SPKI' : 'Fallback'}): ${localVerify.claims.name} [${localVerify.claims.cat}] — ${localVerify.claims.grp}`
                          );
                        }

                        if (effectiveOffline) {
                          const mut: OfflineMutation = {
                            clientMutationId: crypto.randomUUID(),
                            mutationType: 'ATTENDANCE_CHECKIN',
                            deviceLabel: 'Gate-PWA-Scanner',
                            clientRecordedAt: new Date().toISOString(),
                            qrToken,
                            sessionId,
                            venueId,
                            gateLabel
                          };
                          await enqueueEncryptedOfflineMutation(selectedEventId, mut);
                          setOfflineOutbox(await readDecryptedOfflineOutbox(selectedEventId));
                          setStatusMessage(
                            'Offline QR verified & encrypted into IndexedDB sync outbox!'
                          );
                        } else {
                          try {
                            const res = await apiFetch<{ status: string; holderName: string }>(
                              `/api/v1/events/${selectedEventId}/attendance/checkin`,
                              {
                                method: 'POST',
                                body: JSON.stringify({ qrToken, sessionId, venueId, gateLabel })
                              }
                            );
                            setStatusMessage(`${res.status}: ${res.holderName}`);
                            await refreshEventOperationalData(selectedEventId);
                          } catch (err: unknown) {
                            setErrorMessage(
                              err instanceof Error ? err.message : 'Check-in rejected'
                            );
                          }
                        }
                      }}
                    >
                      <h2 id={`${uid}-scan-h`}>
                        Ed25519 Zero-Secret QR Check-In ({effectiveOffline ? 'OFFLINE' : 'ONLINE'})
                      </h2>
                      <p className="field-hint">
                        Manifest Cached:{' '}
                        <strong>
                          {offlineManifest
                            ? `${offlineManifest.eventName} (${offlineManifest.blockedBadgeIds.length} revoked/blocked IDs)`
                            : 'None'}
                        </strong>
                      </p>
                      <div className="field">
                        <label htmlFor={`${uid}-sc-qr`}>Signed CV1 QR Badge Token *</label>
                        <input
                          id={`${uid}-sc-qr`}
                          name="qrToken"
                          type="text"
                          required
                          autoCorrect="off"
                          autoCapitalize="none"
                          spellCheck={false}
                          placeholder="CV1.eyJ2Ijox..."
                        />
                      </div>
                      <div className="grid-2">
                        <div className="field">
                          <label htmlFor={`${uid}-sc-sess`}>Session *</label>
                          <select id={`${uid}-sc-sess`} name="sessionId" required>
                            {sessions.map((s) => (
                              <option key={s.id} value={s.id}>
                                Day {s.dayNumber} {s.period} — {s.title}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className="field">
                          <label htmlFor={`${uid}-sc-ven`}>Venue *</label>
                          <select id={`${uid}-sc-ven`} name="venueId" required>
                            {venues.map((v) => (
                              <option key={v.id} value={v.id}>
                                {v.name}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>
                      <div className="field">
                        <label htmlFor={`${uid}-sc-gate`}>Scanner Gate Label *</label>
                        <input
                          id={`${uid}-sc-gate`}
                          name="gateLabel"
                          type="text"
                          defaultValue="AUDITORIUM-GATE-A"
                          required
                        />
                      </div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
                        <button type="submit" className="btn-primary">
                          Verify Ed25519 Signature &amp; Check In
                        </button>
                        <button
                          type="button"
                          disabled={effectiveOffline || offlineOutbox.length === 0 || isBusy}
                          onClick={handleSyncOfflineOutbox}
                        >
                          Sync Offline Outbox ({offlineOutbox.length})
                        </button>
                      </div>
                      {offlineScanResult && (
                        <p className="banner-status" style={{ marginBlockStart: '0.75rem' }}>
                          {offlineScanResult}
                        </p>
                      )}
                      {lastSyncReceipts.length > 0 && (
                        <div className="field-hint" style={{ marginBlockStart: '0.5rem' }}>
                          Last Sync Outcomes:{' '}
                          {lastSyncReceipts
                            .map((r) => `${r.mutationType}: ${r.outcome}`)
                            .join(' | ')}
                        </div>
                      )}
                    </form>

                    <form
                      className="card"
                      method="POST"
                      action="#reg-delegate"
                      aria-labelledby={`${uid}-ws-del-h`}
                      onSubmit={async (e) => {
                        e.preventDefault();
                        if (!selectedEventId) return;
                        const fd = new FormData(e.currentTarget);
                        try {
                          const created = await apiFetch<{ badgeCode: string; fullName: string }>(
                            `/api/v1/events/${selectedEventId}/delegates`,
                            {
                              method: 'POST',
                              body: JSON.stringify({
                                fullName: String(fd.get('fullName')),
                                phone: String(fd.get('phone')),
                                gender: String(fd.get('gender')),
                                branchOrChurch: String(fd.get('branchOrChurch')),
                                category: String(fd.get('category')),
                                requiresAccommodation: fd.get('requiresAccommodation') === 'on'
                              })
                            }
                          );
                          setStatusMessage(`Accredited ${created.fullName} (${created.badgeCode})`);
                          e.currentTarget.reset();
                          await refreshEventOperationalData(selectedEventId);
                        } catch (err: unknown) {
                          setErrorMessage(
                            err instanceof Error ? err.message : 'Delegate registration failed'
                          );
                        }
                      }}
                    >
                      <h2 id={`${uid}-ws-del-h`}>Desk Registration &amp; VIP Intake</h2>
                      <div className="field">
                        <label htmlFor={`${uid}-wd-name`}>Full Name *</label>
                        <input id={`${uid}-wd-name`} name="fullName" type="text" required />
                      </div>
                      <div className="grid-2">
                        <div className="field">
                          <label htmlFor={`${uid}-wd-phone`}>Phone *</label>
                          <input id={`${uid}-wd-phone`} name="phone" type="tel" required />
                        </div>
                        <div className="field">
                          <label htmlFor={`${uid}-wd-branch`}>Branch / Church *</label>
                          <input id={`${uid}-wd-branch`} name="branchOrChurch" type="text" required />
                        </div>
                      </div>
                      <div className="grid-2">
                        <div className="field">
                          <label htmlFor={`${uid}-wd-gen`}>Gender *</label>
                          <select id={`${uid}-wd-gen`} name="gender">
                            <option value="FEMALE">Female</option>
                            <option value="MALE">Male</option>
                          </select>
                        </div>
                        <div className="field">
                          <label htmlFor={`${uid}-wd-cat`}>Category *</label>
                          <select id={`${uid}-wd-cat`} name="category">
                            <option value="DELEGATE">Delegate</option>
                            <option value="CLERGY">Clergy</option>
                            <option value="VIP">VIP Guest</option>
                            <option value="SPECIAL_GUEST">Special Guest</option>
                          </select>
                        </div>
                      </div>
                      <div className="checkbox-row">
                        <input id={`${uid}-wd-acc`} name="requiresAccommodation" type="checkbox" />
                        <label htmlFor={`${uid}-wd-acc`}>Create Hostel Accommodation Request</label>
                      </div>
                      <button type="submit" className="btn-primary">
                        Register &amp; Issue Signed QR Badge
                      </button>
                    </form>
                  </div>

                  <div
                    tabIndex={0}
                    role="region"
                    aria-labelledby={`${uid}-del-cap`}
                    className="table-wrapper"
                  >
                    <table
                      style={
                        {
                          '--label-2': '"Branch / Church"',
                          '--label-3': '"Category & Status"',
                          '--label-4': '"QR Token"',
                          '--label-5': '"Actions"'
                        } as React.CSSProperties
                      }
                    >
                      <caption id={`${uid}-del-cap`}>
                        Registered Delegates &amp; VIP Accreditation ({delegates.length}) — Session
                        Check-Ins:{' '}
                        {(attendanceSummary?.bySession ?? []).reduce(
                          (acc, s) => acc + s.checkinCount,
                          0
                        )}
                      </caption>
                      <thead>
                        <tr>
                          <th scope="col">Delegate &amp; Badge</th>
                          <th scope="col">Branch / Church</th>
                          <th scope="col">Category &amp; Status</th>
                          <th scope="col">Signed CV1 Token</th>
                          <th scope="col">Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {delegates.map((d) => (
                          <tr key={d.id}>
                            <th scope="row">
                              {d.fullName} (<code>{d.badgeCode}</code>)
                            </th>
                            <td>{d.branchOrChurch}</td>
                            <td>
                              {d.category} —{' '}
                              <span className={statusPillClass(d.accreditationStatus)}>
                                {d.accreditationStatus}
                              </span>
                            </td>
                            <td>
                              <code>{d.qrToken ? `${d.qrToken.slice(0, 26)}…` : 'REDACTED'}</code>
                            </td>
                            <td>
                              <div style={{ display: 'flex', gap: '0.375rem', flexWrap: 'wrap' }}>
                                {d.badgeId && !d.isRevoked && (
                                  <button
                                    type="button"
                                    aria-label={`Print badge for ${d.fullName}`}
                                    onClick={() => handlePreviewBadgeSvg(d.badgeId!, d.fullName)}
                                  >
                                    Print Badge
                                  </button>
                                )}
                                {d.qrToken && (
                                  <button
                                    type="button"
                                    aria-label={`Copy QR token for ${d.fullName}`}
                                    onClick={() => {
                                      navigator.clipboard?.writeText(d.qrToken!);
                                      setStatusMessage(`Copied QR token for ${d.fullName}`);
                                    }}
                                  >
                                    Copy QR
                                  </button>
                                )}
                                {d.accreditationStatus !== 'APPROVED' && (
                                  <button
                                    type="button"
                                    className="btn-primary"
                                    aria-label={`Approve VIP accreditation for ${d.fullName}`}
                                    onClick={() =>
                                      requestStepUpAndRun(
                                        'protocol:vip_accredit',
                                        async (stepUpToken) => {
                                          await apiFetch(
                                            `/api/v1/events/${selectedEventId}/delegates/${d.id}/vip-accredit`,
                                            {
                                              method: 'POST',
                                              stepUpToken,
                                              body: JSON.stringify({
                                                accreditationStatus: 'APPROVED',
                                                protocolClearanceLevel: 'STANDARD_VIP'
                                              })
                                            }
                                          );
                                          setStatusMessage(`VIP pass approved for ${d.fullName}`);
                                          await refreshEventOperationalData(selectedEventId);
                                        }
                                      )
                                    }
                                  >
                                    Approve VIP
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>

              {/* TAB 3: VOLUNTEERS & DUTY ROSTERS */}
              <div
                ref={(el) => {
                  tabPanelRefs.current.volunteers = el;
                }}
                role="tabpanel"
                aria-labelledby={`${uid}-tab-volunteers`}
              >
                <div className="tabpanel-inner">
                  <div className="grid-2" style={{ marginBlockEnd: '1.25rem' }}>
                    <form
                      className="card"
                      method="POST"
                      action="#volunteer"
                      aria-labelledby={`${uid}-vol-h`}
                      onSubmit={async (e) => {
                        e.preventDefault();
                        const fd = new FormData(e.currentTarget);
                        try {
                          await apiFetch('/api/v1/volunteers', {
                            method: 'POST',
                            body: JSON.stringify({
                              fullName: String(fd.get('fullName')),
                              phone: String(fd.get('phone')),
                              homeBranchOrChurch: String(fd.get('homeBranchOrChurch')),
                              primarySkill: String(fd.get('primarySkill')),
                              preferredDepartment: String(fd.get('preferredDepartment')),
                              emergencyContactName: String(fd.get('emergencyContactName')),
                              emergencyContactPhone: String(fd.get('emergencyContactPhone')),
                              emergencyContactRelation: String(fd.get('emergencyContactRelation'))
                            })
                          });
                          setStatusMessage(
                            'Standing volunteer registered with AES-256-GCM encrypted emergency contact.'
                          );
                          e.currentTarget.reset();
                          await refreshOrganisationData();
                        } catch (err: unknown) {
                          setErrorMessage(
                            err instanceof Error ? err.message : 'Volunteer registration failed'
                          );
                        }
                      }}
                    >
                      <h2 id={`${uid}-vol-h`}>Register Permanent Standing Volunteer</h2>
                      <div className="grid-2">
                        <div className="field">
                          <label htmlFor={`${uid}-v-name`}>Full Name *</label>
                          <input id={`${uid}-v-name`} name="fullName" type="text" required />
                        </div>
                        <div className="field">
                          <label htmlFor={`${uid}-v-phone`}>Phone *</label>
                          <input id={`${uid}-v-phone`} name="phone" type="tel" required />
                        </div>
                      </div>
                      <div className="grid-2">
                        <div className="field">
                          <label htmlFor={`${uid}-v-branch`}>Home Branch *</label>
                          <input
                            id={`${uid}-v-branch`}
                            name="homeBranchOrChurch"
                            type="text"
                            required
                          />
                        </div>
                        <div className="field">
                          <label htmlFor={`${uid}-v-skill`}>Primary Skill *</label>
                          <input
                            id={`${uid}-v-skill`}
                            name="primarySkill"
                            type="text"
                            defaultValue="Registered Nurse / Crowd Marshal"
                            required
                          />
                        </div>
                      </div>
                      <div className="field">
                        <label htmlFor={`${uid}-v-dept`}>Preferred Department *</label>
                        <select id={`${uid}-v-dept`} name="preferredDepartment">
                          {DEPARTMENT_CODES.map((c) => (
                            <option key={c} value={c}>
                              {DEPARTMENT_LABELS[c]}
                            </option>
                          ))}
                        </select>
                      </div>
                      <fieldset>
                        <legend>Encrypted Emergency Contact (PII Protected)</legend>
                        <div className="grid-3">
                          <div className="field">
                            <label htmlFor={`${uid}-v-ecn`}>Contact Name *</label>
                            <input
                              id={`${uid}-v-ecn`}
                              name="emergencyContactName"
                              type="text"
                              required
                            />
                          </div>
                          <div className="field">
                            <label htmlFor={`${uid}-v-ecp`}>Contact Phone *</label>
                            <input
                              id={`${uid}-v-ecp`}
                              name="emergencyContactPhone"
                              type="tel"
                              required
                            />
                          </div>
                          <div className="field">
                            <label htmlFor={`${uid}-v-ecr`}>Relation *</label>
                            <input
                              id={`${uid}-v-ecr`}
                              name="emergencyContactRelation"
                              type="text"
                              defaultValue="Spouse"
                              required
                            />
                          </div>
                        </div>
                      </fieldset>
                      <button type="submit" className="btn-primary">
                        Save Standing Volunteer
                      </button>
                    </form>

                    <div className="card">
                      <h2>Deploy Verified Workforce &amp; Schedule Duty Shifts</h2>
                      {selectedEventId && (
                        <form
                          method="POST"
                          action="#deploy-vol"
                          aria-labelledby={`${uid}-dep-h`}
                          onSubmit={async (e) => {
                            e.preventDefault();
                            const fd = new FormData(e.currentTarget);
                            try {
                              await apiFetch(
                                `/api/v1/events/${selectedEventId}/volunteers/deploy`,
                                {
                                  method: 'POST',
                                  body: JSON.stringify({
                                    volunteerId: String(fd.get('volunteerId')),
                                    departmentCode: String(fd.get('departmentCode')),
                                    teamName: String(fd.get('teamName')),
                                    roleTitle: String(fd.get('roleTitle')),
                                    isTeamLeader: fd.get('isTeamLeader') === 'on'
                                  })
                                }
                              );
                              setStatusMessage('Volunteer deployed with signed workforce QR pass.');
                              await refreshEventOperationalData(selectedEventId);
                            } catch (err: unknown) {
                              setErrorMessage(
                                err instanceof Error ? err.message : 'Deployment failed'
                              );
                            }
                          }}
                        >
                          <h3 id={`${uid}-dep-h`}>Deploy Standing Volunteer to Active Convention</h3>
                          <div className="field">
                            <label htmlFor={`${uid}-dp-vol`}>Verified Standing Volunteer *</label>
                            <select id={`${uid}-dp-vol`} name="volunteerId" required>
                              {volunteers.map((v) => (
                                <option key={v.id} value={v.id}>
                                  {v.fullName} ({v.verificationStatus}) — {v.primarySkill}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div className="grid-2">
                            <div className="field">
                              <label htmlFor={`${uid}-dp-dept`}>Department *</label>
                              <select id={`${uid}-dp-dept`} name="departmentCode">
                                {DEPARTMENT_CODES.map((c) => (
                                  <option key={c} value={c}>
                                    {DEPARTMENT_LABELS[c]}
                                  </option>
                                ))}
                              </select>
                            </div>
                            <div className="field">
                              <label htmlFor={`${uid}-dp-team`}>Team Name *</label>
                              <input
                                id={`${uid}-dp-team`}
                                name="teamName"
                                type="text"
                                defaultValue="Alpha Gate Team"
                                required
                              />
                            </div>
                          </div>
                          <div className="field">
                            <label htmlFor={`${uid}-dp-role`}>Role Title *</label>
                            <input
                              id={`${uid}-dp-role`}
                              name="roleTitle"
                              type="text"
                              defaultValue="Shift Marshal"
                              required
                            />
                          </div>
                          <div className="checkbox-row">
                            <input id={`${uid}-dp-tl`} name="isTeamLeader" type="checkbox" />
                            <label htmlFor={`${uid}-dp-tl`}>Designate as Team Leader</label>
                          </div>
                          <button type="submit" className="btn-primary">
                            Deploy to Event Workforce
                          </button>
                        </form>
                      )}
                    </div>
                  </div>

                  <div
                    tabIndex={0}
                    role="region"
                    aria-labelledby={`${uid}-vol-cap`}
                    className="table-wrapper"
                  >
                    <table
                      style={
                        {
                          '--label-2': '"Skill & Dept"',
                          '--label-3': '"Verification"',
                          '--label-4': '"Emergency Contact"',
                          '--label-5': '"Actions"'
                        } as React.CSSProperties
                      }
                    >
                      <caption id={`${uid}-vol-cap`}>
                        Standing Workforce Directory ({volunteers.length}) &amp; Active Deployments (
                        {deployments.length}) — Active Shifts: {shifts.length}
                      </caption>
                      <thead>
                        <tr>
                          <th scope="col">Volunteer</th>
                          <th scope="col">Skill &amp; Preferred Dept</th>
                          <th scope="col">Verification</th>
                          <th scope="col">Emergency Contact</th>
                          <th scope="col">Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {volunteers.map((v) => (
                          <tr key={v.id}>
                            <th scope="row">{v.fullName}</th>
                            <td>
                              {v.primarySkill} ({v.preferredDepartment})
                            </td>
                            <td>
                              <span className={statusPillClass(v.verificationStatus)}>
                                {v.verificationStatus}
                              </span>
                            </td>
                            <td>
                              {v.emergencyContact
                                ? `${v.emergencyContact.name} (${v.emergencyContact.phone})`
                                : 'Encrypted / Restricted'}
                            </td>
                            <td>
                              {v.verificationStatus !== 'VERIFIED' && (
                                <button
                                  type="button"
                                  className="btn-primary"
                                  aria-label={`Verify volunteer ${v.fullName}`}
                                  onClick={async () => {
                                    try {
                                      await apiFetch(`/api/v1/volunteers/${v.id}/verify`, {
                                        method: 'PATCH',
                                        body: JSON.stringify({ verificationStatus: 'VERIFIED' })
                                      });
                                      setStatusMessage(`Verified ${v.fullName}`);
                                      await refreshOrganisationData();
                                    } catch (err: unknown) {
                                      setErrorMessage(
                                        err instanceof Error ? err.message : 'Verify failed'
                                      );
                                    }
                                  }}
                                >
                                  Verify Volunteer
                                </button>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>

              {/* TAB 4: ACCOMMODATION & TRANSPORT */}
              <div
                ref={(el) => {
                  tabPanelRefs.current.logistics = el;
                }}
                role="tabpanel"
                aria-labelledby={`${uid}-tab-logistics`}
              >
                <div className="tabpanel-inner">
                  <div className="grid-2" style={{ marginBlockEnd: '1.25rem' }}>
                    <form
                      className="card"
                      method="POST"
                      action="#alloc-room"
                      aria-labelledby={`${uid}-alloc-h`}
                      onSubmit={async (e) => {
                        e.preventDefault();
                        if (!selectedEventId) return;
                        const fd = new FormData(e.currentTarget);
                        try {
                          const res = await apiFetch<{
                            roomLabel: string;
                            occupiedBeds: number;
                            bedCapacity: number;
                          }>(`/api/v1/events/${selectedEventId}/accommodation/allocate`, {
                            method: 'POST',
                            body: JSON.stringify({
                              requestId: String(fd.get('requestId')),
                              roomId: String(fd.get('roomId'))
                            })
                          });
                          setStatusMessage(
                            `Allocated room ${res.roomLabel} (${res.occupiedBeds}/${res.bedCapacity} beds)`
                          );
                          await refreshEventOperationalData(selectedEventId);
                        } catch (err: unknown) {
                          setErrorMessage(
                            err instanceof Error ? err.message : 'Room allocation rejected'
                          );
                        }
                      }}
                    >
                      <h2 id={`${uid}-alloc-h`}>Capacity-Locked Hostel Room Allocation</h2>
                      <div className="field">
                        <label htmlFor={`${uid}-al-req`}>Pending Accommodation Request *</label>
                        <select id={`${uid}-al-req`} name="requestId" required>
                          {accommodationRequests.map((r) => (
                            <option key={r.id} value={r.id}>
                              {r.delegateName} ({r.priorityTier}) — {r.status}{' '}
                              {r.roomLabel ? `[${r.roomLabel}]` : ''}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="field">
                        <label htmlFor={`${uid}-al-room`}>Target Hostel Room *</label>
                        <select id={`${uid}-al-room`} name="roomId" required>
                          {hostelRooms.map((hr) => (
                            <option key={hr.id} value={hr.id}>
                              {hr.venueName} — {hr.roomLabel} ({hr.genderAllocation}, Cap:{' '}
                              {hr.bedCapacity})
                            </option>
                          ))}
                        </select>
                      </div>
                      <button type="submit" className="btn-primary">
                        Allocate Hostel Bed
                      </button>
                    </form>

                    <form
                      className="card"
                      method="POST"
                      action="#transport"
                      aria-labelledby={`${uid}-tr-h`}
                      onSubmit={async (e) => {
                        e.preventDefault();
                        if (!selectedEventId) return;
                        const fd = new FormData(e.currentTarget);
                        try {
                          await apiFetch(
                            `/api/v1/events/${selectedEventId}/transport/schedules`,
                            {
                              method: 'POST',
                              body: JSON.stringify({
                                routeTitle: String(fd.get('routeTitle')),
                                vehiclePlateOrCode: String(fd.get('vehiclePlateOrCode')),
                                vehicleType: String(fd.get('vehicleType')),
                                seatCapacity: Number(fd.get('seatCapacity') || 30),
                                originLabel: String(fd.get('originLabel')),
                                destinationVenueId: String(fd.get('destinationVenueId')),
                                departureAtIso: new Date().toISOString(),
                                driverName: String(fd.get('driverName')),
                                driverPhone: String(fd.get('driverPhone'))
                              })
                            }
                          );
                          setStatusMessage('Bus / vehicle transport schedule published.');
                          e.currentTarget.reset();
                          await refreshEventOperationalData(selectedEventId);
                        } catch (err: unknown) {
                          setErrorMessage(
                            err instanceof Error ? err.message : 'Transport schedule failed'
                          );
                        }
                      }}
                    >
                      <h2 id={`${uid}-tr-h`}>Bus &amp; Vehicle Dispatch Scheduling</h2>
                      <div className="grid-2">
                        <div className="field">
                          <label htmlFor={`${uid}-tr-rt`}>Route Title *</label>
                          <input
                            id={`${uid}-tr-rt`}
                            name="routeTitle"
                            type="text"
                            defaultValue="Airport Transit Hub → Redemption Camp"
                            required
                          />
                        </div>
                        <div className="field">
                          <label htmlFor={`${uid}-tr-pl`}>Vehicle Plate / Fleet Code *</label>
                          <input
                            id={`${uid}-tr-pl`}
                            name="vehiclePlateOrCode"
                            type="text"
                            defaultValue="BUS-LAG-014"
                            required
                          />
                        </div>
                      </div>
                      <div className="grid-2">
                        <div className="field">
                          <label htmlFor={`${uid}-tr-vt`}>Vehicle Type *</label>
                          <select id={`${uid}-tr-vt`} name="vehicleType">
                            <option value="LUXURY_COACH">Luxury Coach</option>
                            <option value="COASTER_BUS">Coaster Bus</option>
                            <option value="ACCESSIBLE_SHUTTLE">Accessible Shuttle</option>
                            <option value="PROTOCOL_CONVOY">Protocol Convoy</option>
                          </select>
                        </div>
                        <div className="field">
                          <label htmlFor={`${uid}-tr-cap`}>Seat Capacity *</label>
                          <input
                            id={`${uid}-tr-cap`}
                            name="seatCapacity"
                            type="number"
                            min={1}
                            defaultValue={48}
                            required
                          />
                        </div>
                      </div>
                      <div className="grid-2">
                        <div className="field">
                          <label htmlFor={`${uid}-tr-orig`}>Origin Hub *</label>
                          <input
                            id={`${uid}-tr-orig`}
                            name="originLabel"
                            type="text"
                            defaultValue="Ikeja City Transit Terminal"
                            required
                          />
                        </div>
                        <div className="field">
                          <label htmlFor={`${uid}-tr-dest`}>Destination Venue *</label>
                          <select id={`${uid}-tr-dest`} name="destinationVenueId" required>
                            {venues.map((v) => (
                              <option key={v.id} value={v.id}>
                                {v.name}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>
                      <div className="grid-2">
                        <div className="field">
                          <label htmlFor={`${uid}-tr-dn`}>Driver Name *</label>
                          <input id={`${uid}-tr-dn`} name="driverName" type="text" required />
                        </div>
                        <div className="field">
                          <label htmlFor={`${uid}-tr-dp`}>Driver Phone *</label>
                          <input id={`${uid}-tr-dp`} name="driverPhone" type="tel" required />
                        </div>
                      </div>
                      <button type="submit" className="btn-primary">
                        Schedule Vehicle Run
                      </button>
                    </form>
                  </div>

                  <div className="card">
                    <h3>Active Transport Manifests &amp; Arrival Tracking ({transportSchedules.length})</h3>
                    <ul>
                      {transportSchedules.map((ts) => (
                        <li key={ts.id} style={{ marginBlockEnd: '0.5rem' }}>
                          <strong>{ts.routeTitle}</strong> ({ts.vehiclePlateOrCode} /{' '}
                          {ts.vehicleType}) — Manifest: {ts.manifestCount}/{ts.seatCapacity} seats —{' '}
                          <span className={statusPillClass(ts.status)}>{ts.status}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>
              </div>

              {/* TAB 4b: SAFEGUARDING, LIVE FLEET, VENDORS & SELF-SERVICE */}
              <div
                ref={(el) => {
                  tabPanelRefs.current.safeguarding = el;
                }}
                role="tabpanel"
                aria-labelledby={`${uid}-tab-safeguarding`}
              >
                <div className="tabpanel-inner">
                  {!selectedEventId ? (
                    <div className="card">
                      <h2>Select a convention project</h2>
                      <p>Open a convention project to manage safeguarding, fleet and vendors.</p>
                    </div>
                  ) : (
                    <>
                      {/* Child-safety overview */}
                      <div className="card">
                        <h2>Child-Safety &amp; Guardianship Overview</h2>
                        <p className="field-hint">
                          Minors are checked in and out only against a guardian whose signed QR
                          badge matches the one on file. Sensitive departments (
                          {childSafetyOverview?.sensitiveDepartmentStaffing.sensitiveDepartments.join(
                            ', '
                          ) ?? 'Medical, Welfare, Security, Protocol'}
                          ) require a current safeguarding clearance before a volunteer can be
                          deployed.
                        </p>
                        {childSafetyOverview ? (
                          <>
                            <div className="grid-3" style={{ marginBlockEnd: '1rem' }}>
                              <div className="card">
                                <div className="field-hint">Registered Minors</div>
                                <div className="kpi-value">
                                  {childSafetyOverview.minors.totalRegistered}
                                </div>
                                <div className="field-hint">
                                  {childSafetyOverview.minors.withGuardianship} with a registered
                                  guardian
                                </div>
                              </div>
                              <div className="card">
                                <div className="field-hint">Minors On-Site Now</div>
                                <div className="kpi-value">
                                  {childSafetyOverview.minors.currentlyOnSite}
                                </div>
                                <div className="field-hint">latest movement is a check-in</div>
                              </div>
                              <div className="card">
                                <div className="field-hint">Sensitive-Dept Clearance</div>
                                <div className="kpi-value">
                                  {childSafetyOverview.sensitiveDepartmentStaffing.currentlyCleared}/
                                  {childSafetyOverview.sensitiveDepartmentStaffing.deployedVolunteers}
                                </div>
                                <div className="field-hint">
                                  {childSafetyOverview.sensitiveDepartmentStaffing.uncleared}{' '}
                                  uncleared or expired
                                </div>
                              </div>
                            </div>
                            {Object.keys(
                              childSafetyOverview.sensitiveDepartmentStaffing.byDepartment
                            ).length > 0 && (
                              <div
                                tabIndex={0}
                                role="region"
                                aria-label="Sensitive-department clearance"
                                className="table-wrapper"
                              >
                                <table
                                  style={
                                    {
                                      '--label-2': '"Deployed"',
                                      '--label-3': '"Cleared"',
                                      '--label-4': '"Expired / Missing"'
                                    } as React.CSSProperties
                                  }
                                >
                                  <caption>Safeguarding clearance by sensitive department</caption>
                                  <thead>
                                    <tr>
                                      <th scope="col">Department</th>
                                      <th scope="col">Deployed</th>
                                      <th scope="col">Cleared</th>
                                      <th scope="col">Expired / Missing</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {Object.entries(
                                      childSafetyOverview.sensitiveDepartmentStaffing.byDepartment
                                    ).map(([dep, s]) => (
                                      <tr key={dep}>
                                        <th scope="row">
                                          {DEPARTMENT_LABELS[dep as DepartmentCode] ?? dep}
                                        </th>
                                        <td>{s.total}</td>
                                        <td>{s.cleared}</td>
                                        <td>
                                          {s.expiredOrMissing > 0 ? (
                                            <span className="pill pill-critical">
                                              {s.expiredOrMissing}
                                            </span>
                                          ) : (
                                            0
                                          )}
                                        </td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            )}
                          </>
                        ) : (
                          <p>No safeguarding data yet, or you lack Command view permission.</p>
                        )}
                      </div>

                      {/* Volunteer safeguarding clearance */}
                      <form
                        className="card"
                        method="POST"
                        action="#safeguarding-clear"
                        aria-labelledby={`${uid}-sg-h`}
                        onSubmit={async (e) => {
                          e.preventDefault();
                          const fd = new FormData(e.currentTarget);
                          const volunteerId = String(fd.get('volunteerId'));
                          const status = String(fd.get('safeguardingStatus'));
                          const clearedUntil = String(fd.get('clearedUntil') || '');
                          try {
                            await apiFetch(`/api/v1/volunteers/${volunteerId}/safeguarding`, {
                              method: 'PATCH',
                              body: JSON.stringify({
                                safeguardingStatus: status,
                                safeguardingReference: String(fd.get('reference') || '') || undefined,
                                clearedUntil:
                                  status === 'CLEARED' && clearedUntil ? clearedUntil : undefined
                              })
                            });
                            setStatusMessage('Volunteer safeguarding clearance updated.');
                            e.currentTarget.reset();
                            await refreshOrganisationData();
                            if (selectedEventId) await refreshEventOperationalData(selectedEventId);
                          } catch (err: unknown) {
                            setErrorMessage(
                              err instanceof Error ? err.message : 'Clearance update failed'
                            );
                          }
                        }}
                      >
                        <h2 id={`${uid}-sg-h`}>Record Volunteer Safeguarding Clearance</h2>
                        <p className="field-hint">
                          A <code>CLEARED</code> status requires a &ldquo;cleared until&rdquo; date;
                          an expired clearance blocks sensitive-department deployment.
                        </p>
                        <div className="grid-2">
                          <div className="field">
                            <label htmlFor={`${uid}-sg-vol`}>Standing Volunteer *</label>
                            <select id={`${uid}-sg-vol`} name="volunteerId" required>
                              {volunteers.map((v) => (
                                <option key={v.id} value={v.id}>
                                  {v.fullName} — {v.preferredDepartment}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div className="field">
                            <label htmlFor={`${uid}-sg-st`}>Clearance Status *</label>
                            <select id={`${uid}-sg-st`} name="safeguardingStatus" defaultValue="CLEARED">
                              {SAFEGUARDING_STATUSES.map((s) => (
                                <option key={s} value={s}>
                                  {SAFEGUARDING_STATUS_LABELS[s]}
                                </option>
                              ))}
                            </select>
                          </div>
                        </div>
                        <div className="grid-2">
                          <div className="field">
                            <label htmlFor={`${uid}-sg-ref`}>Vetting Reference</label>
                            <input
                              id={`${uid}-sg-ref`}
                              name="reference"
                              type="text"
                              placeholder="e.g. Police clearance ref"
                            />
                          </div>
                          <div className="field">
                            <label htmlFor={`${uid}-sg-until`}>Cleared Until (if cleared)</label>
                            <input id={`${uid}-sg-until`} name="clearedUntil" type="date" />
                          </div>
                        </div>
                        <button type="submit" className="btn-primary">
                          Update Clearance
                        </button>
                      </form>

                      {volunteers.length > 0 && (
                        <div className="card">
                          <h3>Volunteer Clearance &amp; Self-Service Links ({volunteers.length})</h3>
                          <div
                            tabIndex={0}
                            role="region"
                            aria-label="Volunteer safeguarding status"
                            className="table-wrapper"
                          >
                            <table
                              style={
                                {
                                  '--label-2': '"Department"',
                                  '--label-3': '"Clearance"',
                                  '--label-4': '"Cleared Until"',
                                  '--label-5': '"Self-Service Token"'
                                } as React.CSSProperties
                              }
                            >
                              <caption>Standing volunteer safeguarding &amp; self-service</caption>
                              <thead>
                                <tr>
                                  <th scope="col">Volunteer</th>
                                  <th scope="col">Department</th>
                                  <th scope="col">Clearance</th>
                                  <th scope="col">Cleared Until</th>
                                  <th scope="col">Self-Service Token</th>
                                </tr>
                              </thead>
                              <tbody>
                                {volunteers.map((v) => (
                                  <tr key={v.id}>
                                    <th scope="row">{v.fullName}</th>
                                    <td>{v.preferredDepartment}</td>
                                    <td>
                                      <span className={statusPillClass(v.safeguardingStatus ?? 'PENDING')}>
                                        {v.safeguardingStatus
                                          ? SAFEGUARDING_STATUS_LABELS[
                                              v.safeguardingStatus as (typeof SAFEGUARDING_STATUSES)[number]
                                            ] ?? v.safeguardingStatus
                                          : '—'}
                                      </span>
                                    </td>
                                    <td>{v.safeguardingClearedUntil ?? '—'}</td>
                                    <td>
                                      {v.selfServiceToken ? <code>{v.selfServiceToken}</code> : '—'}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                          <p className="field-hint">
                            Share a volunteer&rsquo;s self-service token link so they can view their
                            roster, flag availability and request shift swaps without a login.
                          </p>
                        </div>
                      )}

                      {/* Live bus fleet map */}
                      <div className="card">
                        <h2>Live Bus Fleet Map &amp; Delegate ETA</h2>
                        <p className="field-hint">
                          Drivers push GPS fixes from a tokenised browser link (no native app);
                          delegates get the live ETA over WhatsApp. Positions are simulated in
                          testing — the geometry is identical for a real feed.
                          {transportLiveMap
                            ? ` Updated ${new Date(
                                transportLiveMap.generatedAtIso
                              ).toLocaleTimeString()}.`
                            : ''}
                        </p>
                        {transportLiveMap && transportLiveMap.runs.length > 0 ? (
                          <div
                            tabIndex={0}
                            role="region"
                            aria-label="Live transport runs"
                            className="table-wrapper"
                          >
                            <table
                              style={
                                {
                                  '--label-2': '"Status"',
                                  '--label-3': '"Last Fix"',
                                  '--label-4': '"Distance"',
                                  '--label-5': '"Live ETA"',
                                  '--label-6': '"Ping Age"'
                                } as React.CSSProperties
                              }
                            >
                              <caption>Live fleet positions &amp; estimated arrival</caption>
                              <thead>
                                <tr>
                                  <th scope="col">Route → Destination</th>
                                  <th scope="col">Status</th>
                                  <th scope="col">Last Fix</th>
                                  <th scope="col">Distance</th>
                                  <th scope="col">Live ETA</th>
                                  <th scope="col">Ping Age</th>
                                </tr>
                              </thead>
                              <tbody>
                                {transportLiveMap.runs.map((r) => (
                                  <tr key={r.scheduleId}>
                                    <th scope="row">
                                      {r.routeTitle} → {r.destinationVenueName}
                                      <br />
                                      <code>{r.vehiclePlateOrCode}</code>
                                    </th>
                                    <td>
                                      <span className={statusPillClass(r.status)}>{r.status}</span>
                                    </td>
                                    <td>
                                      {r.lastLatitude !== null && r.lastLongitude !== null
                                        ? `${r.lastLatitude.toFixed(4)}, ${r.lastLongitude.toFixed(4)}`
                                        : 'No fix yet'}
                                    </td>
                                    <td>{r.distanceKm !== null ? `${r.distanceKm} km` : '—'}</td>
                                    <td>
                                      {r.etaMinutes !== null ? (
                                        <strong>~{r.etaMinutes} min</strong>
                                      ) : (
                                        '—'
                                      )}
                                    </td>
                                    <td>
                                      {r.pingAgeSeconds !== null ? `${r.pingAgeSeconds}s ago` : '—'}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        ) : (
                          <p>
                            No transport runs yet. Publish a schedule under Accommodation &amp;
                            Transport; each run issues a driver GPS link.
                          </p>
                        )}
                      </div>

                      {/* Vendor accreditation */}
                      <form
                        className="card"
                        method="POST"
                        action="#vendor-create"
                        aria-labelledby={`${uid}-vend-h`}
                        onSubmit={async (e) => {
                          e.preventDefault();
                          if (!selectedEventId) return;
                          const fd = new FormData(e.currentTarget);
                          try {
                            await apiFetch(`/api/v1/events/${selectedEventId}/vendors`, {
                              method: 'POST',
                              body: JSON.stringify({
                                businessName: String(fd.get('businessName')),
                                contactName: String(fd.get('contactName')),
                                contactPhone: String(fd.get('contactPhone')),
                                category: String(fd.get('category')),
                                commissionRateBps: Number(fd.get('commissionRateBps') || 0)
                              })
                            });
                            setStatusMessage('Vendor registered (pending accreditation).');
                            e.currentTarget.reset();
                            await refreshEventOperationalData(selectedEventId);
                          } catch (err: unknown) {
                            setErrorMessage(
                              err instanceof Error ? err.message : 'Vendor registration failed'
                            );
                          }
                        }}
                      >
                        <h2 id={`${uid}-vend-h`}>Register a Marketplace Vendor</h2>
                        <div className="grid-2">
                          <div className="field">
                            <label htmlFor={`${uid}-vend-bn`}>Business Name *</label>
                            <input id={`${uid}-vend-bn`} name="businessName" type="text" required />
                          </div>
                          <div className="field">
                            <label htmlFor={`${uid}-vend-cat`}>Category *</label>
                            <select id={`${uid}-vend-cat`} name="category" defaultValue="FOOD_AND_DRINK">
                              <option value="FOOD_AND_DRINK">Food &amp; Drink</option>
                              <option value="BOOKS_AND_MEDIA">Books &amp; Media</option>
                              <option value="APPAREL">Apparel</option>
                              <option value="CRAFTS">Crafts</option>
                              <option value="SERVICES">Services</option>
                              <option value="OTHER">Other</option>
                            </select>
                          </div>
                        </div>
                        <div className="grid-2">
                          <div className="field">
                            <label htmlFor={`${uid}-vend-cn`}>Contact Name *</label>
                            <input id={`${uid}-vend-cn`} name="contactName" type="text" required />
                          </div>
                          <div className="field">
                            <label htmlFor={`${uid}-vend-cp`}>Contact Phone *</label>
                            <input id={`${uid}-vend-cp`} name="contactPhone" type="tel" required />
                          </div>
                        </div>
                        <div className="field">
                          <label htmlFor={`${uid}-vend-comm`}>Commission Rate (basis points)</label>
                          <input
                            id={`${uid}-vend-comm`}
                            name="commissionRateBps"
                            type="number"
                            min={0}
                            max={10000}
                            defaultValue={1000}
                          />
                          <span className="field-hint">1000 bps = 10% of gross sales.</span>
                        </div>
                        <button type="submit" className="btn-primary">
                          Register Vendor
                        </button>
                      </form>

                      {vendors.length > 0 && (
                        <div className="card">
                          <h3>Accredited Vendors &amp; Stall Allocation ({vendors.length})</h3>
                          <ul>
                            {vendors.map((vd) => (
                              <li key={vd.id} style={{ marginBlockEnd: '1rem' }}>
                                <strong>{vd.businessName}</strong> ({vd.category}) —{' '}
                                <span className={statusPillClass(vd.accreditationStatus)}>
                                  {vd.accreditationStatus}
                                </span>
                                {vd.stallLabel ? ` — Stall ${vd.stallLabel}` : ''}
                                {vd.allocatedVenueName ? ` @ ${vd.allocatedVenueName}` : ''}
                                <div className="field-hint">
                                  Commission {vd.commissionRateBps / 100}% — Gross ₦
                                  {(vd.grossTotalMinor / 100).toLocaleString()} / Commission ₦
                                  {(vd.commissionTotalMinor / 100).toLocaleString()}
                                </div>
                                <form
                                  method="POST"
                                  action="#vendor-accredit"
                                  style={{ marginBlockStart: '0.5rem' }}
                                  onSubmit={async (e) => {
                                    e.preventDefault();
                                    if (!selectedEventId) return;
                                    const fd = new FormData(e.currentTarget);
                                    const venueId = String(fd.get('allocatedVenueId') || '');
                                    try {
                                      await apiFetch(
                                        `/api/v1/events/${selectedEventId}/vendors/${vd.id}/accreditation`,
                                        {
                                          method: 'PATCH',
                                          body: JSON.stringify({
                                            accreditationStatus: String(fd.get('accreditationStatus')),
                                            stallLabel: String(fd.get('stallLabel') || '') || undefined,
                                            allocatedVenueId: venueId || undefined
                                          })
                                        }
                                      );
                                      setStatusMessage(`Vendor ${vd.businessName} updated.`);
                                      await refreshEventOperationalData(selectedEventId);
                                    } catch (err: unknown) {
                                      setErrorMessage(
                                        err instanceof Error ? err.message : 'Accreditation failed'
                                      );
                                    }
                                  }}
                                >
                                  <div className="grid-3">
                                    <div className="field">
                                      <label htmlFor={`${uid}-va-st-${vd.id}`}>Status</label>
                                      <select
                                        id={`${uid}-va-st-${vd.id}`}
                                        name="accreditationStatus"
                                        defaultValue="ACCREDITED"
                                      >
                                        <option value="ACCREDITED">Accredited</option>
                                        <option value="PENDING">Pending</option>
                                        <option value="SUSPENDED">Suspended</option>
                                        <option value="REJECTED">Rejected</option>
                                      </select>
                                    </div>
                                    <div className="field">
                                      <label htmlFor={`${uid}-va-sl-${vd.id}`}>Stall Label</label>
                                      <input
                                        id={`${uid}-va-sl-${vd.id}`}
                                        name="stallLabel"
                                        type="text"
                                        defaultValue={vd.stallLabel ?? ''}
                                      />
                                    </div>
                                    <div className="field">
                                      <label htmlFor={`${uid}-va-vn-${vd.id}`}>Allocate Venue</label>
                                      <select id={`${uid}-va-vn-${vd.id}`} name="allocatedVenueId" defaultValue="">
                                        <option value="">— none —</option>
                                        {venues.map((vn) => (
                                          <option key={vn.id} value={vn.id}>
                                            {vn.name}
                                          </option>
                                        ))}
                                      </select>
                                    </div>
                                  </div>
                                  <button type="submit" className="btn-secondary">
                                    Apply Accreditation
                                  </button>
                                </form>
                                {vd.accreditationStatus === 'ACCREDITED' && (
                                  <form
                                    method="POST"
                                    action="#vendor-commission"
                                    style={{ marginBlockStart: '0.5rem' }}
                                    onSubmit={async (e) => {
                                      e.preventDefault();
                                      if (!selectedEventId) return;
                                      const fd = new FormData(e.currentTarget);
                                      try {
                                        await apiFetch(
                                          `/api/v1/events/${selectedEventId}/vendors/${vd.id}/commission`,
                                          {
                                            method: 'POST',
                                            body: JSON.stringify({
                                              periodLabel: String(fd.get('periodLabel')),
                                              grossAmountMinor: Math.round(
                                                Number(fd.get('grossAmountNaira') || 0) * 100
                                              )
                                            })
                                          }
                                        );
                                        setStatusMessage(`Commission recorded for ${vd.businessName}.`);
                                        e.currentTarget.reset();
                                        await refreshEventOperationalData(selectedEventId);
                                      } catch (err: unknown) {
                                        setErrorMessage(
                                          err instanceof Error ? err.message : 'Commission failed'
                                        );
                                      }
                                    }}
                                  >
                                    <div className="grid-2">
                                      <div className="field">
                                        <label htmlFor={`${uid}-vc-pl-${vd.id}`}>Period Label</label>
                                        <input
                                          id={`${uid}-vc-pl-${vd.id}`}
                                          name="periodLabel"
                                          type="text"
                                          defaultValue="Day 1"
                                          required
                                        />
                                      </div>
                                      <div className="field">
                                        <label htmlFor={`${uid}-vc-amt-${vd.id}`}>Gross Sales (₦)</label>
                                        <input
                                          id={`${uid}-vc-amt-${vd.id}`}
                                          name="grossAmountNaira"
                                          type="number"
                                          min={0}
                                          step="0.01"
                                          required
                                        />
                                      </div>
                                    </div>
                                    <button type="submit" className="btn-secondary">
                                      Record Commission
                                    </button>
                                  </form>
                                )}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}

                      {/* Volunteer self-service: shift swaps & recognition */}
                      <form
                        className="card"
                        method="POST"
                        action="#recognition"
                        aria-labelledby={`${uid}-rec-h`}
                        onSubmit={async (e) => {
                          e.preventDefault();
                          if (!selectedEventId) return;
                          const fd = new FormData(e.currentTarget);
                          const volunteerId = String(fd.get('volunteerId'));
                          try {
                            await apiFetch(
                              `/api/v1/events/${selectedEventId}/volunteers/${volunteerId}/recognition`,
                              {
                                method: 'POST',
                                body: JSON.stringify({
                                  points: Number(fd.get('points') || 0),
                                  reason: String(fd.get('reason') || '') || undefined
                                })
                              }
                            );
                            setStatusMessage('Recognition points awarded.');
                            e.currentTarget.reset();
                            await refreshEventOperationalData(selectedEventId);
                          } catch (err: unknown) {
                            setErrorMessage(
                              err instanceof Error ? err.message : 'Award failed'
                            );
                          }
                        }}
                      >
                        <h2 id={`${uid}-rec-h`}>Award Volunteer Recognition Points</h2>
                        <div className="grid-2">
                          <div className="field">
                            <label htmlFor={`${uid}-rec-vol`}>Deployed Volunteer *</label>
                            <select id={`${uid}-rec-vol`} name="volunteerId" required>
                              {deployments.map((d) => (
                                <option key={d.deploymentId} value={d.volunteerId}>
                                  {d.fullName} — {d.departmentCode} / {d.teamName}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div className="field">
                            <label htmlFor={`${uid}-rec-pts`}>Points *</label>
                            <input
                              id={`${uid}-rec-pts`}
                              name="points"
                              type="number"
                              min={1}
                              max={1000}
                              defaultValue={10}
                              required
                            />
                          </div>
                        </div>
                        <div className="field">
                          <label htmlFor={`${uid}-rec-why`}>Reason</label>
                          <input id={`${uid}-rec-why`} name="reason" type="text" />
                        </div>
                        <button type="submit" className="btn-primary">
                          Award Points
                        </button>
                      </form>

                      <div className="card">
                        <h3>Volunteer Shift-Swap Requests ({shiftSwaps.length})</h3>
                        {shiftSwaps.length === 0 ? (
                          <p>No shift-swap requests. Volunteers raise these from self-service.</p>
                        ) : (
                          <ul>
                            {shiftSwaps.map((sw) => (
                              <li key={sw.id} style={{ marginBlockEnd: '0.75rem' }}>
                                <strong>{sw.volunteerName}</strong> — {sw.shiftTitle} ({sw.shiftDate}){' '}
                                <span className={statusPillClass(sw.status)}>{sw.status}</span>
                                {sw.reason ? <div className="field-hint">“{sw.reason}”</div> : null}
                                {sw.status === 'OPEN' && (
                                  <div style={{ display: 'flex', gap: '0.5rem', marginBlockStart: '0.5rem' }}>
                                    {(['APPROVED', 'DECLINED'] as const).map((res) => (
                                      <button
                                        key={res}
                                        type="button"
                                        className={res === 'APPROVED' ? 'btn-primary' : 'btn-secondary'}
                                        onClick={async () => {
                                          if (!selectedEventId) return;
                                          try {
                                            await apiFetch(
                                              `/api/v1/events/${selectedEventId}/shift-swaps/${sw.id}`,
                                              {
                                                method: 'PATCH',
                                                body: JSON.stringify({ resolution: res })
                                              }
                                            );
                                            setStatusMessage(`Shift-swap ${res.toLowerCase()}.`);
                                            await refreshEventOperationalData(selectedEventId);
                                          } catch (err: unknown) {
                                            setErrorMessage(
                                              err instanceof Error ? err.message : 'Resolve failed'
                                            );
                                          }
                                        }}
                                      >
                                        {res === 'APPROVED' ? 'Approve' : 'Decline'}
                                      </button>
                                    ))}
                                  </div>
                                )}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </>
                  )}
                </div>
              </div>

              {/* TAB 5: WELFARE & RESOURCE DISTRIBUTION */}
              <div
                ref={(el) => {
                  tabPanelRefs.current.welfare = el;
                }}
                role="tabpanel"
                aria-labelledby={`${uid}-tab-welfare`}
              >
                <div className="tabpanel-inner">
                  <div className="grid-2" style={{ marginBlockEnd: '1.25rem' }}>
                    <form
                      className="card"
                      method="POST"
                      action="#welfare-item"
                      aria-labelledby={`${uid}-wi-h`}
                      onSubmit={async (e) => {
                        e.preventDefault();
                        if (!selectedEventId) return;
                        const fd = new FormData(e.currentTarget);
                        try {
                          await apiFetch(`/api/v1/events/${selectedEventId}/welfare/inventory`, {
                            method: 'POST',
                            body: JSON.stringify({
                              skuCode: String(fd.get('skuCode')),
                              itemName: String(fd.get('itemName')),
                              category: String(fd.get('category')),
                              unitLabel: String(fd.get('unitLabel')),
                              initialQuantity: Number(fd.get('initialQuantity') || 500)
                            })
                          });
                          setStatusMessage('Welfare / meal inventory item stocked.');
                          e.currentTarget.reset();
                          await refreshEventOperationalData(selectedEventId);
                        } catch (err: unknown) {
                          setErrorMessage(
                            err instanceof Error ? err.message : 'Inventory creation failed'
                          );
                        }
                      }}
                    >
                      <h2 id={`${uid}-wi-h`}>Meal &amp; Supply Inventory Planning</h2>
                      <div className="grid-2">
                        <div className="field">
                          <label htmlFor={`${uid}-wi-sku`}>SKU Code *</label>
                          <input
                            id={`${uid}-wi-sku`}
                            name="skuCode"
                            type="text"
                            defaultValue="MEAL-DAY1-DINNER"
                            required
                          />
                        </div>
                        <div className="field">
                          <label htmlFor={`${uid}-wi-cat`}>Category *</label>
                          <select id={`${uid}-wi-cat`} name="category">
                            <option value="MEAL_PACK">Meal Pack</option>
                            <option value="WATER_BEVERAGE">Water &amp; Beverage</option>
                            <option value="VOLUNTEER_REFRESHMENT">Volunteer Refreshment</option>
                            <option value="RELIEF_STIPEND">Relief Stipend</option>
                          </select>
                        </div>
                      </div>
                      <div className="field">
                        <label htmlFor={`${uid}-wi-name`}>Supply Item Name *</label>
                        <input
                          id={`${uid}-wi-name`}
                          name="itemName"
                          type="text"
                          defaultValue="Day 1 Evening Convocation Hot Meal Pack"
                          required
                        />
                      </div>
                      <div className="grid-2">
                        <div className="field">
                          <label htmlFor={`${uid}-wi-qty`}>Initial Stock Quantity *</label>
                          <input
                            id={`${uid}-wi-qty`}
                            name="initialQuantity"
                            type="number"
                            min={1}
                            defaultValue={2000}
                            required
                          />
                        </div>
                        <div className="field">
                          <label htmlFor={`${uid}-wi-unit`}>Unit Label *</label>
                          <input
                            id={`${uid}-wi-unit`}
                            name="unitLabel"
                            type="text"
                            defaultValue="packs"
                            required
                          />
                        </div>
                      </div>
                      <button type="submit" className="btn-primary">
                        Add Inventory Supply Line
                      </button>
                    </form>

                    <form
                      className="card"
                      method="POST"
                      action="#welfare-dist"
                      aria-labelledby={`${uid}-wd-h`}
                      onSubmit={async (e) => {
                        e.preventDefault();
                        if (!selectedEventId) return;
                        const fd = new FormData(e.currentTarget);
                        const inventoryItemId = String(fd.get('inventoryItemId'));
                        const qrToken = String(fd.get('qrToken')).trim();
                        const distributionWindow = String(fd.get('distributionWindow')).toUpperCase();
                        const venueId = String(fd.get('venueId'));

                        try {
                          if (effectiveOffline) {
                            if (offlineManifest) {
                              const check = await verifyQrBadgeOffline(qrToken, offlineManifest);
                              if (!check.valid) {
                                setErrorMessage(`Offline QR Verify Blocked: ${check.reason}`);
                                return;
                              }
                            }
                            const mut: OfflineMutation = {
                              clientMutationId: crypto.randomUUID(),
                              mutationType: 'WELFARE_DISTRIBUTION',
                              deviceLabel: 'Dining-Hall-PWA',
                              clientRecordedAt: new Date().toISOString(),
                              inventoryItemId,
                              qrToken,
                              distributionWindow,
                              quantity: 1,
                              venueId
                            };
                            await enqueueEncryptedOfflineMutation(selectedEventId, mut);
                            setOfflineOutbox(await readDecryptedOfflineOutbox(selectedEventId));
                            setStatusMessage(
                              'Offline meal/welfare distribution encrypted in IndexedDB outbox.'
                            );
                          } else {
                            const res = await apiFetch<{
                              beneficiaryName: string;
                              remainingQuantity: number;
                            }>(`/api/v1/events/${selectedEventId}/welfare/distribute`, {
                              method: 'POST',
                              body: JSON.stringify({
                                inventoryItemId,
                                qrToken,
                                distributionWindow,
                                quantity: 1,
                                venueId
                              })
                            });
                            setStatusMessage(
                              `Distributed to ${res.beneficiaryName} (Remaining: ${res.remainingQuantity})`
                            );
                            await refreshEventOperationalData(selectedEventId);
                          }
                        } catch (err: unknown) {
                          setErrorMessage(
                            err instanceof Error ? err.message : 'Distribution rejected'
                          );
                        }
                      }}
                    >
                      <h2 id={`${uid}-wd-h`}>
                        QR-Verified Meal / Resource Distribution (Anti-Double-Dip)
                      </h2>
                      <div className="field">
                        <label htmlFor={`${uid}-wdist-item`}>Inventory Item *</label>
                        <select id={`${uid}-wdist-item`} name="inventoryItemId" required>
                          {welfareInventory.map((w) => (
                            <option key={w.id} value={w.id}>
                              {w.itemName} (Remaining: {w.remainingQuantity} {w.unitLabel})
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="field">
                        <label htmlFor={`${uid}-wdist-qr`}>Beneficiary Signed QR Token *</label>
                        <input
                          id={`${uid}-wdist-qr`}
                          name="qrToken"
                          type="text"
                          required
                          autoCorrect="off"
                          autoCapitalize="none"
                          spellCheck={false}
                        />
                      </div>
                      <div className="grid-2">
                        <div className="field">
                          <label htmlFor={`${uid}-wdist-win`}>Distribution Window Code *</label>
                          <input
                            id={`${uid}-wdist-win`}
                            name="distributionWindow"
                            type="text"
                            defaultValue="DAY1_DINNER"
                            required
                          />
                        </div>
                        <div className="field">
                          <label htmlFor={`${uid}-wdist-ven`}>Distribution Venue *</label>
                          <select id={`${uid}-wdist-ven`} name="venueId" required>
                            {venues.map((v) => (
                              <option key={v.id} value={v.id}>
                                {v.name}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>
                      <button type="submit" className="btn-primary">
                        Verify QR &amp; Record Distribution
                      </button>
                    </form>
                  </div>

                  {userDepartments.includes('WELFARE') && (
                    <div className="card">
                      <h3>
                        WELFARE Dept Workspace — Confidential Individual Hardship Requests (
                        {confidentialWelfareCases.length})
                      </h3>
                      <p className="field-hint">
                        Protected by PostgreSQL FORCE RLS (<code>app_has_department(&apos;WELFARE&apos;)</code>)
                        and AES-256-GCM WELFARE AAD encryption. Executives see aggregated counts &amp;
                        spend totals only.
                      </p>
                      <form
                        method="POST"
                        action="#conf-welfare"
                        onSubmit={async (e) => {
                          e.preventDefault();
                          if (!selectedEventId) return;
                          const fd = new FormData(e.currentTarget);
                          try {
                            await apiFetch(
                              `/api/v1/events/${selectedEventId}/welfare/confidential-requests`,
                              {
                                method: 'POST',
                                body: JSON.stringify({
                                  requestCategory: String(fd.get('requestCategory')),
                                  beneficiaryName: String(fd.get('beneficiaryName')),
                                  beneficiaryPhone: String(fd.get('beneficiaryPhone')),
                                  confidentialCaseNotes: String(fd.get('confidentialCaseNotes')),
                                  approvedReliefAmountMinor:
                                    Number(fd.get('approvedReliefNaira') || 0) * 100
                                })
                              }
                            );
                            setStatusMessage('Confidential welfare hardship case encrypted & saved.');
                            e.currentTarget.reset();
                            await refreshEventOperationalData(selectedEventId);
                          } catch (err: unknown) {
                            setErrorMessage(
                              err instanceof Error ? err.message : 'Welfare case failed'
                            );
                          }
                        }}
                      >
                        <div className="grid-3">
                          <div className="field">
                            <label htmlFor={`${uid}-cw-cat`}>Category *</label>
                            <select id={`${uid}-cw-cat`} name="requestCategory">
                              <option value="EMERGENCY_TRAVEL_AID">Emergency Travel Aid</option>
                              <option value="FOOD_ASSISTANCE">Food Assistance</option>
                              <option value="FAMILY_SUPPORT">Family Support</option>
                            </select>
                          </div>
                          <div className="field">
                            <label htmlFor={`${uid}-cw-name`}>Beneficiary Name *</label>
                            <input id={`${uid}-cw-name`} name="beneficiaryName" type="text" required />
                          </div>
                          <div className="field">
                            <label htmlFor={`${uid}-cw-ph`}>Phone *</label>
                            <input id={`${uid}-cw-ph`} name="beneficiaryPhone" type="tel" required />
                          </div>
                        </div>
                        <div className="grid-2">
                          <div className="field">
                            <label htmlFor={`${uid}-cw-notes`}>Confidential Case Notes *</label>
                            <input
                              id={`${uid}-cw-notes`}
                              name="confidentialCaseNotes"
                              type="text"
                              required
                            />
                          </div>
                          <div className="field">
                            <label htmlFor={`${uid}-cw-amt`}>Approved Relief Grant (NGN)</label>
                            <input
                              id={`${uid}-cw-amt`}
                              name="approvedReliefNaira"
                              type="number"
                              min={0}
                              defaultValue={25000}
                            />
                          </div>
                        </div>
                        <button type="submit" className="btn-primary">
                          Log Confidential Welfare Case
                        </button>
                      </form>
                    </div>
                  )}
                </div>
              </div>

              {/* TAB 6: EXECUTIVE REPORTING, ACCOUNTABILITY & BUDGETS */}
              <div
                ref={(el) => {
                  tabPanelRefs.current.executive = el;
                }}
                role="tabpanel"
                aria-labelledby={`${uid}-tab-executive`}
              >
                <div className="tabpanel-inner">
                  {executiveReport && (
                    <div className="grid-3" style={{ marginBlockEnd: '1.25rem' }}>
                      <div className="card">
                        <div className="field-hint">Registered Delegates / Session Check-Ins</div>
                        <div className="kpi-value">
                          {executiveReport.attendanceReport.totalRegisteredDelegates} /{' '}
                          {executiveReport.attendanceReport.totalSessionCheckins}
                        </div>
                        <div className="field-hint">
                          Branches: {executiveReport.attendanceReport.participatingBranchesCount} |
                          Offline Synced: {executiveReport.attendanceReport.offlineSyncedCheckins}
                        </div>
                      </div>
                      <div className="card">
                        <div className="field-hint">Event Budget vs Approved Expenditure</div>
                        <div className="kpi-value">
                          NGN {(executiveReport.financialAccountability.totalApprovedSpendMinor / 100).toLocaleString()}{' '}
                          / {(executiveReport.financialAccountability.totalBudgetMinor / 100).toLocaleString()}
                        </div>
                        <div className="field-hint">
                          Workforce Fulfillment:{' '}
                          {executiveReport.volunteerPerformance.fulfillmentRatePercent}% (
                          {executiveReport.volunteerPerformance.deployedVolunteers} deployed)
                        </div>
                      </div>
                      <div className="card">
                        <div className="field-hint">Privacy-Preserving Rollups &amp; Audit Chain</div>
                        <div className="kpi-value">
                          <span
                            className={
                              executiveReport.auditLedgerIntegrity.chainValid
                                ? 'pill pill-operational'
                                : 'pill pill-critical'
                            }
                          >
                            {executiveReport.auditLedgerIntegrity.chainValid
                              ? `HMAC Chain Verified (${executiveReport.auditLedgerIntegrity.totalAuditEvents} events)`
                              : 'Audit Chain Broken'}
                          </span>
                        </div>
                        <div className="field-hint">
                          Medical Cases:{' '}
                          {executiveReport.privacyPreservingConfidentialRollups.medical?.totalCases ?? 0}{' '}
                          | Welfare Cases:{' '}
                          {executiveReport.privacyPreservingConfidentialRollups.confidentialWelfare
                            ?.totalRequests ?? 0}{' '}
                          (<code>AGGREGATED_ONLY_PII_REDACTED</code>)
                        </div>
                      </div>
                    </div>
                  )}

                  {yearOverYearReport && yearOverYearReport.editionsInLineage > 1 && (
                    <div className="card" style={{ marginBlockEnd: '1.25rem' }}>
                      <h2>Year-over-Year Edition Analytics</h2>
                      <p className="field-hint">
                        Metrics across every edition in this convention&apos;s clone lineage (
                        {yearOverYearReport.editionsInLineage} editions). Deltas compare the current
                        edition to the previous one.
                      </p>
                      {yearOverYearReport.comparisonToPreviousEdition && (
                        <div className="grid-3" style={{ marginBlockEnd: '1rem' }}>
                          <div className="card">
                            <div className="field-hint">
                              Registered Delegates vs{' '}
                              {yearOverYearReport.comparisonToPreviousEdition.previousEditionName}
                            </div>
                            <div className="kpi-value">
                              {formatSignedPercent(
                                yearOverYearReport.comparisonToPreviousEdition
                                  .registeredDelegatesDeltaPercent
                              )}
                            </div>
                          </div>
                          <div className="card">
                            <div className="field-hint">Unique Attendees Delta</div>
                            <div className="kpi-value">
                              {formatSignedPercent(
                                yearOverYearReport.comparisonToPreviousEdition
                                  .uniqueAttendeesDeltaPercent
                              )}
                            </div>
                          </div>
                          <div className="card">
                            <div className="field-hint">Incidents / Budget Spend Delta</div>
                            <div className="kpi-value">
                              {formatSignedPercent(
                                yearOverYearReport.comparisonToPreviousEdition.incidentsDeltaPercent
                              )}{' '}
                              /{' '}
                              {formatSignedPercent(
                                yearOverYearReport.comparisonToPreviousEdition
                                  .budgetSpendDeltaPercent
                              )}
                            </div>
                          </div>
                        </div>
                      )}
                      <div
                        tabIndex={0}
                        role="region"
                        aria-label="Edition-by-edition metrics"
                        className="table-wrapper"
                      >
                        <table
                          style={
                            {
                              '--label-2': '"Dates"',
                              '--label-3': '"Registered"',
                              '--label-4': '"Unique Check-Ins"',
                              '--label-5': '"Incidents"',
                              '--label-6': '"Budget Spend (NGN)"'
                            } as React.CSSProperties
                          }
                        >
                          <caption>Edition-by-Edition Metrics (oldest first)</caption>
                          <thead>
                            <tr>
                              <th scope="col">Edition</th>
                              <th scope="col">Dates</th>
                              <th scope="col">Registered</th>
                              <th scope="col">Unique Check-Ins</th>
                              <th scope="col">Incidents</th>
                              <th scope="col">Budget Spend (NGN)</th>
                            </tr>
                          </thead>
                          <tbody>
                            {yearOverYearReport.timeline.map((ed) => (
                              <tr key={ed.eventId}>
                                <th scope="row">
                                  {ed.name}{' '}
                                  {ed.eventId === yearOverYearReport.currentEventId && (
                                    <span className="pill pill-operational">Current</span>
                                  )}
                                </th>
                                <td>
                                  {ed.startDate} → {ed.endDate}
                                </td>
                                <td>{ed.metrics.totalRegisteredDelegates}</td>
                                <td>{ed.metrics.uniqueCheckedInAttendees}</td>
                                <td>
                                  {ed.metrics.totalIncidents} ({ed.metrics.resolvedIncidents}{' '}
                                  resolved)
                                </td>
                                <td>
                                  {(ed.metrics.budgetSpentApprovedMinor / 100).toLocaleString()}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}

                  <div className="grid-2" style={{ marginBlockEnd: '1.25rem' }}>
                    <form
                      className="card"
                      method="POST"
                      action="#budget"
                      aria-labelledby={`${uid}-bud-h`}
                      onSubmit={async (e) => {
                        e.preventDefault();
                        if (!selectedEventId) return;
                        const fd = new FormData(e.currentTarget);
                        try {
                          await apiFetch(`/api/v1/events/${selectedEventId}/budgets`, {
                            method: 'POST',
                            body: JSON.stringify({
                              departmentCode: String(fd.get('departmentCode')),
                              lineTitle: String(fd.get('lineTitle')),
                              currencyCode: 'NGN',
                              allocatedAmountMinor: Number(fd.get('allocatedNaira') || 0) * 100
                            })
                          });
                          setStatusMessage('Departmental budget line allocated.');
                          e.currentTarget.reset();
                          await refreshEventOperationalData(selectedEventId);
                        } catch (err: unknown) {
                          setErrorMessage(err instanceof Error ? err.message : 'Budget line failed');
                        }
                      }}
                    >
                      <h2 id={`${uid}-bud-h`}>Allocate Departmental Budget Line</h2>
                      <div className="field">
                        <label htmlFor={`${uid}-bl-dept`}>Department *</label>
                        <select id={`${uid}-bl-dept`} name="departmentCode">
                          {DEPARTMENT_CODES.map((c) => (
                            <option key={c} value={c}>
                              {DEPARTMENT_LABELS[c]}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="field">
                        <label htmlFor={`${uid}-bl-title`}>Budget Line Title *</label>
                        <input
                          id={`${uid}-bl-title`}
                          name="lineTitle"
                          type="text"
                          defaultValue="Camp Catering & Bulk Water Provision"
                          required
                        />
                      </div>
                      <div className="field">
                        <label htmlFor={`${uid}-bl-amt`}>Allocated Budget (NGN) *</label>
                        <input
                          id={`${uid}-bl-amt`}
                          name="allocatedNaira"
                          type="number"
                          min={1}
                          defaultValue={5000000}
                          required
                        />
                      </div>
                      <button type="submit" className="btn-primary">
                        Create Budget Line
                      </button>
                    </form>

                    <form
                      className="card"
                      method="POST"
                      action="#expenditure"
                      aria-labelledby={`${uid}-exp-h`}
                      onSubmit={async (e) => {
                        e.preventDefault();
                        if (!selectedEventId) return;
                        const fd = new FormData(e.currentTarget);
                        try {
                          await apiFetch(`/api/v1/events/${selectedEventId}/expenditures`, {
                            method: 'POST',
                            body: JSON.stringify({
                              budgetLineId: String(fd.get('budgetLineId')),
                              vendorOrPayee: String(fd.get('vendorOrPayee')),
                              description: String(fd.get('description')),
                              amountMinor: Number(fd.get('amountNaira') || 0) * 100,
                              receiptReference: String(fd.get('receiptReference'))
                            })
                          });
                          setStatusMessage('Department expenditure logged for Step-Up MFA approval.');
                          e.currentTarget.reset();
                          await refreshEventOperationalData(selectedEventId);
                        } catch (err: unknown) {
                          setErrorMessage(
                            err instanceof Error ? err.message : 'Expenditure log failed'
                          );
                        }
                      }}
                    >
                      <h2 id={`${uid}-exp-h`}>Log Departmental Expenditure Claim</h2>
                      <div className="field">
                        <label htmlFor={`${uid}-ex-bl`}>Budget Line *</label>
                        <select id={`${uid}-ex-bl`} name="budgetLineId" required>
                          {budgets.map((b) => (
                            <option key={b.id} value={b.id}>
                              {b.departmentCode} — {b.lineTitle} (Rem: NGN{' '}
                              {(b.remainingAmountMinor / 100).toLocaleString()})
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="grid-2">
                        <div className="field">
                          <label htmlFor={`${uid}-ex-ven`}>Vendor / Payee *</label>
                          <input id={`${uid}-ex-ven`} name="vendorOrPayee" type="text" required />
                        </div>
                        <div className="field">
                          <label htmlFor={`${uid}-ex-ref`}>Receipt / Invoice Ref *</label>
                          <input
                            id={`${uid}-ex-ref`}
                            name="receiptReference"
                            type="text"
                            defaultValue="INV-2026-089"
                            required
                          />
                        </div>
                      </div>
                      <div className="grid-2">
                        <div className="field">
                          <label htmlFor={`${uid}-ex-amt`}>Amount (NGN) *</label>
                          <input
                            id={`${uid}-ex-amt`}
                            name="amountNaira"
                            type="number"
                            min={1}
                            required
                          />
                        </div>
                        <div className="field">
                          <label htmlFor={`${uid}-ex-desc`}>Description *</label>
                          <input id={`${uid}-ex-desc`} name="description" type="text" required />
                        </div>
                      </div>
                      <button type="submit" className="btn-primary">
                        Submit Expenditure Voucher
                      </button>
                    </form>
                  </div>

                  <div
                    tabIndex={0}
                    role="region"
                    aria-labelledby={`${uid}-exp-cap`}
                    className="table-wrapper"
                  >
                    <table
                      style={
                        {
                          '--label-2': '"Department"',
                          '--label-3': '"Amount"',
                          '--label-4': '"Status"',
                          '--label-5': '"Approval"'
                        } as React.CSSProperties
                      }
                    >
                      <caption id={`${uid}-exp-cap`}>
                        Departmental Expenditure Accountability ({expenditures.length})
                      </caption>
                      <thead>
                        <tr>
                          <th scope="col">Vendor &amp; Description</th>
                          <th scope="col">Department</th>
                          <th scope="col">Amount</th>
                          <th scope="col">Status</th>
                          <th scope="col">Step-Up MFA Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {expenditures.map((ex) => (
                          <tr key={ex.id}>
                            <th scope="row">
                              {ex.vendorOrPayee} — {ex.description} (<code>{ex.receiptReference}</code>)
                            </th>
                            <td>{ex.departmentCode}</td>
                            <td>NGN {(ex.amountMinor / 100).toLocaleString()}</td>
                            <td>
                              <span className={statusPillClass(ex.approvalStatus)}>
                                {ex.approvalStatus}
                              </span>
                            </td>
                            <td>
                              {ex.approvalStatus === 'PENDING' && (
                                <button
                                  type="button"
                                  className="btn-primary"
                                  aria-label={`Approve expenditure for ${ex.vendorOrPayee}`}
                                  onClick={() =>
                                    requestStepUpAndRun('budget:approve', async (stepUpToken) => {
                                      await apiFetch(
                                        `/api/v1/events/${selectedEventId}/expenditures/${ex.id}/approve`,
                                        {
                                          method: 'POST',
                                          stepUpToken,
                                          body: JSON.stringify({ approvalStatus: 'APPROVED' })
                                        }
                                      );
                                      setStatusMessage(`Approved expenditure ${ex.receiptReference}`);
                                      await refreshEventOperationalData(selectedEventId);
                                    })
                                  }
                                >
                                  Step-Up Approve
                                </button>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>

              {/* TAB 7: PERMANENT ORG, MULTI-VENUE FACILITIES, REUSABLE TEMPLATES & STAFF */}
              <div
                ref={(el) => {
                  tabPanelRefs.current.org = el;
                }}
                role="tabpanel"
                aria-labelledby={`${uid}-tab-org`}
              >
                <div className="tabpanel-inner">
                  <div className="grid-2" style={{ marginBlockEnd: '1.25rem' }}>
                    <form
                      className="card"
                      method="POST"
                      action="#venue"
                      aria-labelledby={`${uid}-ven-h`}
                      onSubmit={async (e) => {
                        e.preventDefault();
                        const fd = new FormData(e.currentTarget);
                        try {
                          await apiFetch('/api/v1/org/venues', {
                            method: 'POST',
                            body: JSON.stringify({
                              name: String(fd.get('name')),
                              code: String(fd.get('code')),
                              category: String(fd.get('category')),
                              campusName: String(fd.get('campusName')),
                              capacity: Number(fd.get('capacity') || 5000)
                            })
                          });
                          setStatusMessage('Permanent multi-venue facility added.');
                          e.currentTarget.reset();
                          await refreshOrganisationData();
                        } catch (err: unknown) {
                          setErrorMessage(
                            err instanceof Error ? err.message : 'Venue creation failed'
                          );
                        }
                      }}
                    >
                      <h2 id={`${uid}-ven-h`}>1. Add Permanent Multi-Venue Facility</h2>
                      <div className="grid-2">
                        <div className="field">
                          <label htmlFor={`${uid}-vn-name`}>Facility Name *</label>
                          <input
                            id={`${uid}-vn-name`}
                            name="name"
                            type="text"
                            defaultValue="Glory Arena Main Auditorium"
                            required
                          />
                        </div>
                        <div className="field">
                          <label htmlFor={`${uid}-vn-code`}>Facility Code *</label>
                          <input
                            id={`${uid}-vn-code`}
                            name="code"
                            type="text"
                            defaultValue="AUD-MAIN"
                            required
                          />
                        </div>
                      </div>
                      <div className="grid-3">
                        <div className="field">
                          <label htmlFor={`${uid}-vn-cat`}>Category *</label>
                          <select id={`${uid}-vn-cat`} name="category">
                            {VENUE_CATEGORIES.map((c) => (
                              <option key={c} value={c}>
                                {c}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className="field">
                          <label htmlFor={`${uid}-vn-camp`}>Camp / Location *</label>
                          <input
                            id={`${uid}-vn-camp`}
                            name="campusName"
                            type="text"
                            defaultValue="Kilometre 46 Camp City"
                            required
                          />
                        </div>
                        <div className="field">
                          <label htmlFor={`${uid}-vn-cap`}>Capacity *</label>
                          <input
                            id={`${uid}-vn-cap`}
                            name="capacity"
                            type="number"
                            min={1}
                            defaultValue={50000}
                            required
                          />
                        </div>
                      </div>
                      <button type="submit" className="btn-primary">
                        Save Permanent Venue
                      </button>
                    </form>

                    <form
                      className="card"
                      method="POST"
                      action="#event"
                      aria-labelledby={`${uid}-ev-h`}
                      onSubmit={async (e) => {
                        e.preventDefault();
                        const fd = new FormData(e.currentTarget);
                        try {
                          const created = await apiFetch<{ id: string; name: string; slug: string }>(
                            '/api/v1/events',
                            {
                              method: 'POST',
                              body: JSON.stringify({
                                name: String(fd.get('name')),
                                slug: String(fd.get('slug')),
                                theme: String(fd.get('theme')),
                                startDate: String(fd.get('startDate')),
                                endDate: String(fd.get('endDate')),
                                expectedAttendance: Number(fd.get('expectedAttendance') || 25000),
                                venueIds: venues.map((v) => v.id)
                              })
                            }
                          );
                          setSelectedEventId(created.id);
                          setPortalEventSlug(created.slug);
                          setStatusMessage(
                            `Created convention "${created.name}" with fresh Ed25519 QR signing keypair.`
                          );
                          await refreshOrganisationData();
                        } catch (err: unknown) {
                          setErrorMessage(
                            err instanceof Error ? err.message : 'Convention creation failed'
                          );
                        }
                      }}
                    >
                      <h2 id={`${uid}-ev-h`}>2. Launch Convention Project</h2>
                      <div className="grid-2">
                        <div className="field">
                          <label htmlFor={`${uid}-ev-name`}>Convention Name *</label>
                          <input
                            id={`${uid}-ev-name`}
                            name="name"
                            type="text"
                            defaultValue="Annual Holy Convocation 2026"
                            required
                          />
                        </div>
                        <div className="field">
                          <label htmlFor={`${uid}-ev-slug`}>Portal Slug *</label>
                          <input
                            id={`${uid}-ev-slug`}
                            name="slug"
                            type="text"
                            autoCorrect="off"
                            autoCapitalize="none"
                            spellCheck={false}
                            defaultValue="holy-convocation-2026"
                            required
                          />
                        </div>
                      </div>
                      <div className="field">
                        <label htmlFor={`${uid}-ev-theme`}>Theme</label>
                        <input
                          id={`${uid}-ev-theme`}
                          name="theme"
                          type="text"
                          defaultValue="Overflowing Grace & Revival"
                        />
                      </div>
                      <div className="grid-3">
                        <div className="field">
                          <label htmlFor={`${uid}-ev-sd`}>Start Date *</label>
                          <input
                            id={`${uid}-ev-sd`}
                            name="startDate"
                            type="date"
                            defaultValue="2026-12-18"
                            required
                          />
                        </div>
                        <div className="field">
                          <label htmlFor={`${uid}-ev-ed`}>End Date *</label>
                          <input
                            id={`${uid}-ev-ed`}
                            name="endDate"
                            type="date"
                            defaultValue="2026-12-23"
                            required
                          />
                        </div>
                        <div className="field">
                          <label htmlFor={`${uid}-ev-exp`}>Expected Attendance *</label>
                          <input
                            id={`${uid}-ev-exp`}
                            name="expectedAttendance"
                            type="number"
                            min={10}
                            defaultValue={50000}
                            required
                          />
                        </div>
                      </div>
                      <button type="submit" className="btn-primary" disabled={venues.length === 0}>
                        Create Convention ({venues.length} Venues Linked)
                      </button>
                    </form>
                  </div>

                  <div className="card" style={{ marginBlockEnd: '1.25rem' }}>
                    <h2>Public Registration Control</h2>
                    <p className="field-hint">
                      Open or close public self-registration for each convention. When open, anyone
                      can register at the shared link and the event is listed on the public{' '}
                      <code>/register</code> directory. Close it to stop new public sign-ups.
                    </p>
                    {events.length === 0 ? (
                      <p className="field-hint">
                        Create a convention above to manage its public registration.
                      </p>
                    ) : (
                      <ul style={{ listStyle: 'none', padding: 0, display: 'grid', gap: '0.75rem' }}>
                        {events.map((ev) => (
                          <li
                            key={ev.id}
                            className="card"
                            style={{
                              display: 'flex',
                              gap: '1rem',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              flexWrap: 'wrap'
                            }}
                          >
                            <div>
                              <strong>{ev.name}</strong>{' '}
                              <span
                                className={
                                  ev.publicRegistrationOpen
                                    ? 'pill pill-operational'
                                    : 'pill pill-pending'
                                }
                              >
                                {ev.publicRegistrationOpen
                                  ? 'REGISTRATION OPEN'
                                  : 'REGISTRATION CLOSED'}
                              </span>
                              <div className="field-hint" style={{ wordBreak: 'break-all' }}>
                                {appOrigin}/r/{session.organisation.slug}/{ev.slug}
                              </div>
                            </div>
                            <button
                              type="button"
                              className={ev.publicRegistrationOpen ? 'btn-danger' : 'btn-primary'}
                              onClick={async () => {
                                const open = !ev.publicRegistrationOpen;
                                setErrorMessage('');
                                try {
                                  await apiFetch(
                                    `/api/v1/events/${encodeURIComponent(ev.id)}/registration`,
                                    { method: 'PATCH', body: JSON.stringify({ open }) }
                                  );
                                  setStatusMessage(
                                    `Public registration ${open ? 'opened' : 'closed'} for ${ev.name}.`
                                  );
                                  await refreshOrganisationData();
                                } catch (err: unknown) {
                                  setErrorMessage(
                                    err instanceof Error
                                      ? err.message
                                      : 'Could not update registration'
                                  );
                                }
                              }}
                            >
                              {ev.publicRegistrationOpen ? 'Close registration' : 'Open registration'}
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>

                  <div className="grid-2" style={{ marginBlockEnd: '1.25rem' }}>
                    {selectedEventId && (
                      <form
                        className="card"
                        method="POST"
                        action="#duplicate-event"
                        aria-labelledby={`${uid}-dup-h`}
                        onSubmit={(e) => {
                          e.preventDefault();
                          const fd = new FormData(e.currentTarget);
                          const payload = {
                            newName: String(fd.get('newName')),
                            newSlug: String(fd.get('newSlug')),
                            newStartDate: String(fd.get('newStartDate')),
                            newEndDate: String(fd.get('newEndDate')),
                            copySessions: true,
                            copyBudgetLines: true,
                            copyShiftTemplates: true,
                            copyWelfareSupplyPlan: true
                          };
                          requestStepUpAndRun('event:duplicate', async (stepUpToken) => {
                            const cloned = await apiFetch<{
                              id: string;
                              name: string;
                              copiedSummary: {
                                sessions: number;
                                shiftTemplates: number;
                                budgetLines: number;
                                welfareSupplyItems: number;
                              };
                            }>(`/api/v1/events/${selectedEventId}/duplicate`, {
                              method: 'POST',
                              stepUpToken,
                              body: JSON.stringify(payload)
                            });
                            setSelectedEventId(cloned.id);
                            setStatusMessage(
                              `Duplicated "${cloned.name}" (Copied ${cloned.copiedSummary.sessions} sessions, ${cloned.copiedSummary.budgetLines} budgets, ${cloned.copiedSummary.welfareSupplyItems} supplies).`
                            );
                            await refreshOrganisationData();
                          });
                        }}
                      >
                        <h2 id={`${uid}-dup-h`}>
                          Reusable Event Template — Duplicate Active Convention (Step-Up MFA)
                        </h2>
                        <div className="grid-2">
                          <div className="field">
                            <label htmlFor={`${uid}-dp-name`}>Next Convention Name *</label>
                            <input
                              id={`${uid}-dp-name`}
                              name="newName"
                              type="text"
                              defaultValue="Easter Camp Convocation 2027"
                              required
                            />
                          </div>
                          <div className="field">
                            <label htmlFor={`${uid}-dp-slug`}>Next Slug *</label>
                            <input
                              id={`${uid}-dp-slug`}
                              name="newSlug"
                              type="text"
                              defaultValue="easter-convocation-2027"
                              required
                            />
                          </div>
                        </div>
                        <div className="grid-2">
                          <div className="field">
                            <label htmlFor={`${uid}-dp-sd`}>New Start Date *</label>
                            <input
                              id={`${uid}-dp-sd`}
                              name="newStartDate"
                              type="date"
                              defaultValue="2027-04-02"
                              required
                            />
                          </div>
                          <div className="field">
                            <label htmlFor={`${uid}-dp-ed`}>New End Date *</label>
                            <input
                              id={`${uid}-dp-ed`}
                              name="newEndDate"
                              type="date"
                              defaultValue="2027-04-06"
                              required
                            />
                          </div>
                        </div>
                        <button type="submit" className="btn-primary">
                          Verify Step-Up MFA &amp; Clone Convention Blueprint
                        </button>
                      </form>
                    )}

                    <form
                      className="card"
                      method="POST"
                      action="#staff"
                      aria-labelledby={`${uid}-st-h`}
                      onSubmit={async (e) => {
                        e.preventDefault();
                        const fd = new FormData(e.currentTarget);
                        const deptCode = String(fd.get('departmentCode') ?? '');
                        try {
                          await apiFetch('/api/v1/auth/staff', {
                            method: 'POST',
                            body: JSON.stringify({
                              fullName: String(fd.get('fullName')),
                              email: String(fd.get('email')),
                              password: String(fd.get('password')),
                              orgRole: String(fd.get('orgRole')),
                              departmentMemberships: deptCode
                                ? [
                                    {
                                      departmentCode: deptCode,
                                      departmentRole: String(fd.get('departmentRole') || 'DEPT_HEAD')
                                    }
                                  ]
                                : []
                            })
                          });
                          setStatusMessage('Departmental staff / executive account provisioned.');
                          e.currentTarget.reset();
                          await refreshOrganisationData();
                        } catch (err: unknown) {
                          setErrorMessage(
                            err instanceof Error ? err.message : 'Staff creation failed'
                          );
                        }
                      }}
                    >
                      <h2 id={`${uid}-st-h`}>Provision Department Staff &amp; Executive Accounts</h2>
                      <div className="grid-2">
                        <div className="field">
                          <label htmlFor={`${uid}-st-name`}>Full Name *</label>
                          <input id={`${uid}-st-name`} name="fullName" type="text" required />
                        </div>
                        <div className="field">
                          <label htmlFor={`${uid}-st-em`}>Email *</label>
                          <input id={`${uid}-st-em`} name="email" type="email" required />
                        </div>
                      </div>
                      <div className="grid-2">
                        <div className="field">
                          <label htmlFor={`${uid}-st-pw`}>Initial Password (12+ chars) *</label>
                          <input
                            id={`${uid}-st-pw`}
                            name="password"
                            type="password"
                            minLength={12}
                            defaultValue="Department#2026!"
                            required
                          />
                        </div>
                        <div className="field">
                          <label htmlFor={`${uid}-st-or`}>Organisation Role *</label>
                          <select id={`${uid}-st-or`} name="orgRole" defaultValue="DEPARTMENT_STAFF">
                            {ORG_ROLES.map((r) => (
                              <option key={r} value={r}>
                                {r}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>
                      <div className="grid-2">
                        <div className="field">
                          <label htmlFor={`${uid}-st-dc`}>Department Workspace Assignment</label>
                          <select id={`${uid}-st-dc`} name="departmentCode" defaultValue="MEDICAL">
                            <option value="">None (Executive / Org-Level Only)</option>
                            {DEPARTMENT_CODES.map((c) => (
                              <option key={c} value={c}>
                                {DEPARTMENT_LABELS[c]}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className="field">
                          <label htmlFor={`${uid}-st-dr`}>Department Role</label>
                          <select id={`${uid}-st-dr`} name="departmentRole" defaultValue="DEPT_HEAD">
                            <option value="DEPT_HEAD">Department Head</option>
                            <option value="TEAM_LEADER">Team Leader</option>
                            <option value="FIELD_OFFICER">Field Officer</option>
                          </select>
                        </div>
                      </div>
                      <button type="submit" className="btn-primary">
                        Create Staff Account
                      </button>
                    </form>
                  </div>

                  <div className="grid-2">
                    {selectedEventId && (
                      <form
                        className="card"
                        method="POST"
                        action="#session"
                        aria-labelledby={`${uid}-sess-h`}
                        onSubmit={async (e) => {
                          e.preventDefault();
                          const fd = new FormData(e.currentTarget);
                          const dateStr = String(fd.get('sessionDate'));
                          try {
                            await apiFetch(`/api/v1/events/${selectedEventId}/sessions`, {
                              method: 'POST',
                              body: JSON.stringify({
                                title: String(fd.get('title')),
                                sessionDate: dateStr,
                                dayNumber: Number(fd.get('dayNumber') || 1),
                                period: String(fd.get('period')),
                                venueId: String(fd.get('venueId')),
                                startsAtIso: `${dateStr}T18:00:00.000Z`,
                                endsAtIso: `${dateStr}T22:00:00.000Z`
                              })
                            });
                            setStatusMessage('Convention plenary/venue session added.');
                            await refreshEventOperationalData(selectedEventId);
                          } catch (err: unknown) {
                            setErrorMessage(
                              err instanceof Error ? err.message : 'Session creation failed'
                            );
                          }
                        }}
                      >
                        <h3 id={`${uid}-sess-h`}>Add Convention Session &amp; Hostel Room</h3>
                        <div className="grid-2">
                          <div className="field">
                            <label htmlFor={`${uid}-ss-title`}>Session Title *</label>
                            <input
                              id={`${uid}-ss-title`}
                              name="title"
                              type="text"
                              defaultValue="Opening Night Revival Plenary"
                              required
                            />
                          </div>
                          <div className="field">
                            <label htmlFor={`${uid}-ss-ven`}>Venue *</label>
                            <select id={`${uid}-ss-ven`} name="venueId" required>
                              {venues.map((v) => (
                                <option key={v.id} value={v.id}>
                                  {v.name}
                                </option>
                              ))}
                            </select>
                          </div>
                        </div>
                        <div className="grid-3">
                          <div className="field">
                            <label htmlFor={`${uid}-ss-dt`}>Date *</label>
                            <input
                              id={`${uid}-ss-dt`}
                              name="sessionDate"
                              type="date"
                              defaultValue="2026-12-18"
                              required
                            />
                          </div>
                          <div className="field">
                            <label htmlFor={`${uid}-ss-day`}>Day # *</label>
                            <input
                              id={`${uid}-ss-day`}
                              name="dayNumber"
                              type="number"
                              min={1}
                              defaultValue={1}
                              required
                            />
                          </div>
                          <div className="field">
                            <label htmlFor={`${uid}-ss-per`}>Period *</label>
                            <select id={`${uid}-ss-per`} name="period">
                              <option value="EVENING">Evening</option>
                              <option value="MORNING">Morning</option>
                              <option value="AFTERNOON">Afternoon</option>
                              <option value="VIGIL">Night Vigil</option>
                            </select>
                          </div>
                        </div>
                        <button type="submit" className="btn-primary">
                          Add Session
                        </button>
                      </form>
                    )}

                    <form
                      className="card"
                      method="POST"
                      action="#hostel-room"
                      aria-labelledby={`${uid}-hr-h`}
                      onSubmit={async (e) => {
                        e.preventDefault();
                        const fd = new FormData(e.currentTarget);
                        try {
                          await apiFetch('/api/v1/org/hostel-rooms', {
                            method: 'POST',
                            body: JSON.stringify({
                              venueId: String(fd.get('venueId')),
                              roomLabel: String(fd.get('roomLabel')),
                              genderAllocation: String(fd.get('genderAllocation')),
                              bedCapacity: Number(fd.get('bedCapacity') || 8)
                            })
                          });
                          setStatusMessage('Hostel room added to permanent facility inventory.');
                          await refreshOrganisationData();
                        } catch (err: unknown) {
                          setErrorMessage(err instanceof Error ? err.message : 'Room creation failed');
                        }
                      }}
                    >
                      <h3 id={`${uid}-hr-h`}>Add Hostel Block Room &amp; Bed Capacity</h3>
                      <div className="field">
                        <label htmlFor={`${uid}-hr-ven`}>Facility / Hostel Block *</label>
                        <select id={`${uid}-hr-ven`} name="venueId" required>
                          {venues.map((v) => (
                            <option key={v.id} value={v.id}>
                              {v.name} ({v.category})
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="grid-3">
                        <div className="field">
                          <label htmlFor={`${uid}-hr-lbl`}>Room Label *</label>
                          <input
                            id={`${uid}-hr-lbl`}
                            name="roomLabel"
                            type="text"
                            defaultValue="Cedar-Block-A101"
                            required
                          />
                        </div>
                        <div className="field">
                          <label htmlFor={`${uid}-hr-gen`}>Allocation *</label>
                          <select id={`${uid}-hr-gen`} name="genderAllocation">
                            <option value="FEMALE">Female</option>
                            <option value="MALE">Male</option>
                            <option value="FAMILY">Family</option>
                            <option value="VIP">VIP Chalet</option>
                          </select>
                        </div>
                        <div className="field">
                          <label htmlFor={`${uid}-hr-cap`}>Bed Capacity *</label>
                          <input
                            id={`${uid}-hr-cap`}
                            name="bedCapacity"
                            type="number"
                            min={1}
                            defaultValue={8}
                            required
                          />
                        </div>
                      </div>
                      <button type="submit" className="btn-primary" disabled={venues.length === 0}>
                        Add Hostel Room
                      </button>
                    </form>
                  </div>

                  <div className="card" style={{ marginBlockStart: '1.25rem' }}>
                    <h3>
                      Staff Accounts ({staffList.length}) &amp; Approved SOP Procedures ({sops.length})
                    </h3>
                    <ul>
                      {staffList.map((st) => (
                        <li key={st.id}>
                          <strong>{st.fullName}</strong> ({st.email}) — {st.orgRole} — Departments:{' '}
                          {st.departmentMemberships.map((m) => m.departmentCode).join(', ') || 'None'}
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>
              </div>
            </div>
          </>
        )}
      </main>

      <footer className="app-footer">
        © {new Date().getFullYear()} ConvocationOS · Operated by Mode Digital Creations ·{' '}
        <a href="/privacy">Privacy</a> · <a href="/terms">Terms</a>
      </footer>

      {/* Native <dialog> 1: Single-Use Step-Up MFA Challenge (no role="dialog" or aria-modal per `dialog` guide) */}
      <dialog ref={stepUpDialogRef} aria-labelledby={`${uid}-stepup-title`}>
        <h1 id={`${uid}-stepup-title`} style={{ fontSize: '1.25rem', margin: 0 }}>
          Step-Up TOTP MFA Verification Required
        </h1>
        <p className="field-hint" style={{ margin: 0 }}>
          High-consequence action (<code>{stepUpPurpose}</code>) requires a fresh single-use 6-digit
          authenticator code.
        </p>
        <form onSubmit={handleStepUpSubmit}>
          <div className="field">
            <label htmlFor={`${uid}-stepup-input`}>6-Digit TOTP Code *</label>
            <input
              id={`${uid}-stepup-input`}
              name="totpCode"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              pattern="\d{6}"
              maxLength={6}
              required
              autoFocus
              value={stepUpCodeInput}
              onChange={(e) => setStepUpCodeInput(e.target.value)}
            />
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
            <button
              type="button"
              onClick={() => {
                stepUpDialogRef.current?.close('cancel');
              }}
            >
              Cancel
            </button>
            <button type="submit" className="btn-primary" disabled={isBusy}>
              Verify &amp; Execute
            </button>
          </div>
        </form>
      </dialog>

      {/* Native <dialog> 2: Printable SVG Accreditation Badge Pass */}
      <dialog ref={badgeDialogRef} aria-labelledby={`${uid}-badge-dlg-title`}>
        <h1 id={`${uid}-badge-dlg-title`} style={{ fontSize: '1.25rem', margin: 0 }}>
          Printable Accreditation Pass — {badgePreviewTitle}
        </h1>
        {badgePreviewDataUri && (
          <div style={{ display: 'grid', placeItems: 'center' }}>
            <img
              src={badgePreviewDataUri}
              alt={`Printable accreditation badge pass for ${badgePreviewTitle}`}
              width={315}
              height={450}
              style={{ maxInlineSize: '100%', blockSize: 'auto' }}
            />
          </div>
        )}
        <form method="dialog" style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
          <button value="close" autoFocus>
            Close Preview
          </button>
        </form>
      </dialog>
    </div>
  );
}
