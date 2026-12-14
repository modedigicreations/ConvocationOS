import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  canReadConfidentialDepartmentRecord,
  resolveEffectivePermissions,
  STEP_UP_MFA_PERMISSIONS,
  OfflineSyncBatchSchema,
  BootstrapOrganisationSchema,
  CreateEventSchema,
  CreateEventSessionSchema
} from './index.js';

test('Principle #4 privacy boundary: Executives do not gain raw confidential Medical or Welfare permissions', () => {
  const execPerms = resolveEffectivePermissions('ORG_OWNER', []);
  assert.equal(execPerms.has('executive:view'), true);
  assert.equal(execPerms.has('command:view'), true);
  assert.equal(execPerms.has('medical:confidential'), false);
  assert.equal(execPerms.has('welfare:confidential'), false);
  assert.equal(canReadConfidentialDepartmentRecord([], 'MEDICAL'), false);
  assert.equal(canReadConfidentialDepartmentRecord([], 'WELFARE'), false);
});

test('Department-scoped memberships unlock strictly their own confidential permissions', () => {
  const medicalStaffPerms = resolveEffectivePermissions('DEPARTMENT_STAFF', [
    { departmentCode: 'MEDICAL', departmentRole: 'FIELD_OFFICER' }
  ]);
  assert.equal(medicalStaffPerms.has('medical:confidential'), true);
  assert.equal(medicalStaffPerms.has('welfare:confidential'), false);
  assert.equal(
    canReadConfidentialDepartmentRecord(
      [{ departmentCode: 'MEDICAL', departmentRole: 'FIELD_OFFICER' }],
      'MEDICAL'
    ),
    true
  );
  assert.equal(
    canReadConfidentialDepartmentRecord(
      [{ departmentCode: 'MEDICAL', departmentRole: 'FIELD_OFFICER' }],
      'WELFARE'
    ),
    false
  );
});

test('High-consequence actions require single-use Step-Up MFA', () => {
  assert.equal(STEP_UP_MFA_PERMISSIONS.has('event:duplicate'), true);
  assert.equal(STEP_UP_MFA_PERMISSIONS.has('protocol:vip_accredit'), true);
  assert.equal(STEP_UP_MFA_PERMISSIONS.has('command:broadcast'), true);
  assert.equal(STEP_UP_MFA_PERMISSIONS.has('budget:approve'), true);
});

test('OfflineSyncBatchSchema validates discriminated union field mutations', () => {
  const parsed = OfflineSyncBatchSchema.parse({
    mutations: [
      {
        clientMutationId: randomUUID(),
        mutationType: 'ATTENDANCE_CHECKIN',
        deviceLabel: 'Gate-North-Scanner-01',
        clientRecordedAt: new Date().toISOString(),
        qrToken: 'CV1.' + 'a'.repeat(40) + '.' + 'b'.repeat(40),
        sessionId: randomUUID(),
        venueId: randomUUID(),
        gateLabel: 'NORTH-AUDITORIUM-1'
      }
    ]
  });
  assert.equal(parsed.mutations.length, 1);

  const validOrg = BootstrapOrganisationSchema.safeParse({
    organisationName: 'Redemption National Convocation',
    organisationSlug: 'redemption-convocation',
    ownerFullName: 'Grace Adeyemi',
    ownerEmail: 'grace@example.org',
    ownerPassword: 'StrongPassword#2026!'
  });
  assert.equal(validOrg.success, true);

  const invertedEvent = CreateEventSchema.safeParse({
    name: 'Invalid Convention',
    slug: 'invalid-convention',
    startDate: '2026-12-22',
    endDate: '2026-12-18',
    expectedAttendance: 5000,
    venueIds: [randomUUID()]
  });
  assert.equal(invertedEvent.success, false);

  const invertedSession = CreateEventSessionSchema.safeParse({
    title: 'Inverted Session',
    sessionDate: '2026-12-18',
    dayNumber: 1,
    period: 'EVENING',
    venueId: randomUUID(),
    startsAtIso: '2026-12-18T22:00:00.000Z',
    endsAtIso: '2026-12-18T18:00:00.000Z'
  });
  assert.equal(invertedSession.success, false);
});
