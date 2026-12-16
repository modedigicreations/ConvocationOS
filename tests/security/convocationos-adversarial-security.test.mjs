import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { computeTotpCode, verifyQrBadgeToken } from '../../packages/crypto/dist/index.js';

// Directory holding the PostgreSQL binaries (initdb, pg_ctl, postgres).
// Overridable via PG_BIN so the suite runs on Linux/CI, not only on a
// Homebrew macOS workstation (e.g. PG_BIN=/usr/lib/postgresql/16/bin).
const PG_BIN = process.env.PG_BIN ?? '/opt/homebrew/bin';

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function jsonReq(baseUrl, path, { method = 'GET', token, stepUpToken, body } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers['authorization'] = `Bearer ${token}`;
  if (stepUpToken) headers['x-step-up-token'] = stepUpToken;
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function enrollAndEnableTotp(baseUrl, token) {
  const setup = await jsonReq(baseUrl, '/api/v1/auth/mfa/setup', {
    method: 'POST',
    token,
    body: {}
  });
  assert.equal(setup.status, 201);
  const secret = setup.data.secretBase32;
  const baseStep = Math.floor(Date.now() / 30_000);
  // Use baseStep - 1 for initial enrollment so baseStep and baseStep + 1 remain fresh for immediate step-ups
  const code = computeTotpCode(secret, baseStep - 1);
  const enable = await jsonReq(baseUrl, '/api/v1/auth/mfa/enable', {
    method: 'POST',
    token,
    body: { totpCode: code }
  });
  assert.equal(enable.status, 201);
  return { secret, nextStepOffset: 0 };
}

async function mintStepUp(baseUrl, token, mfaState, purpose) {
  const step = Math.floor(Date.now() / 30_000) + mfaState.nextStepOffset;
  mfaState.nextStepOffset += 1;
  const code = computeTotpCode(mfaState.secret, step);
  const res = await jsonReq(baseUrl, '/api/v1/auth/mfa/step-up', {
    method: 'POST',
    token,
    body: { totpCode: code, purpose }
  });
  assert.equal(res.status, 201, `Expected 201 minting step-up for ${purpose}, got ${res.status}`);
  return res.data.stepUpToken;
}

test('ConvocationOS End-to-End Adversarial Security, Department Privacy RLS & Offline Sync Suite', async (t) => {
  const pgDataDir = mkdtempSync(join(tmpdir(), 'convocationos-pg-'));
  const pgPort = await getFreePort();
  const apiPort = await getFreePort();
  const appRolePw = 'convocation_rls_test_pw_2026';

  execFileSync(join(PG_BIN, 'initdb'), ['-D', pgDataDir, '-A', 'trust', '-U', 'postgres'], {
    stdio: 'ignore'
  });
  execFileSync(
    join(PG_BIN, 'pg_ctl'),
    ['-D', pgDataDir, '-o', `-p ${pgPort} -h 127.0.0.1 -k ${pgDataDir}`, '-w', 'start'],
    { stdio: 'ignore' }
  );

  const adminPool = new pg.Pool({
    connectionString: `postgresql://postgres@127.0.0.1:${pgPort}/postgres`
  });
  await adminPool.query('CREATE DATABASE convocationos_test;');
  await adminPool.end();

  process.env.PORT = String(apiPort);
  process.env.DATABASE_ADMIN_URL = `postgresql://postgres@127.0.0.1:${pgPort}/convocationos_test`;
  process.env.DATABASE_APP_URL = `postgresql://convocation_app:${appRolePw}@127.0.0.1:${pgPort}/convocationos_test`;
  process.env.DB_APP_ROLE_PASSWORD = appRolePw;
  process.env.CONVOCATION_MASTER_KEK_HEX =
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  process.env.CONVOCATION_AUDIT_HMAC_HEX =
    'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
  process.env.CONVOCATION_JWT_SECRET =
    'convocationos-adversarial-test-jwt-secret-key-32-bytes-plus!';

  const { createConvocationApiApp } = await import('../../apps/api/dist/main.js');
  const app = await createConvocationApiApp();
  await app.listen(apiPort, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${apiPort}`;

  const rawAppPool = new pg.Pool({
    connectionString: process.env.DATABASE_APP_URL
  });
  const rawAdminVerifyPool = new pg.Pool({
    connectionString: process.env.DATABASE_ADMIN_URL
  });

  t.after(async () => {
    await rawAppPool.end().catch(() => {});
    await rawAdminVerifyPool.end().catch(() => {});
    await app.close().catch(() => {});
    try {
      execFileSync(join(PG_BIN, 'pg_ctl'), ['-D', pgDataDir, '-m', 'immediate', 'stop'], {
        stdio: 'ignore'
      });
    } catch {
      // ignore shutdown race
    }
    rmSync(pgDataDir, { recursive: true, force: true });
  });

  // ==========================================================================
  // 1. Bootstrap Two Isolated Tenants, Refresh Reuse Revocation & MFA Replay
  // ==========================================================================
  let tenantA;
  let tenantB;
  let ownerAMfa;
  let medicalToken;
  let welfareToken;
  let protocolToken;
  let protocolMfa;
  let securityToken;
  let securityMfa;
  let executiveViewerToken;

  await t.test('1. Auth hardening: refresh token reuse family revocation, TOTP replay defense & department staff', async () => {
    const bootA = await jsonReq(baseUrl, '/api/v1/auth/bootstrap', {
      method: 'POST',
      body: {
        organisationName: 'Grace Tabernacle International',
        organisationSlug: 'grace-convocation',
        primaryColorHex: '#0f766e',
        ownerFullName: 'Pastor Chinedu Eze',
        ownerEmail: 'owner@grace.org',
        ownerPassword: 'OwnerStrongPassword#2026!'
      }
    });
    assert.equal(bootA.status, 201);
    tenantA = bootA.data;

    const bootB = await jsonReq(baseUrl, '/api/v1/auth/bootstrap', {
      method: 'POST',
      body: {
        organisationName: 'Rival Fellowship Assembly',
        organisationSlug: 'rival-assembly',
        primaryColorHex: '#1d4ed8',
        ownerFullName: 'Rev Paul',
        ownerEmail: 'owner@rival.org',
        ownerPassword: 'RivalStrongPassword#2026!'
      }
    });
    assert.equal(bootB.status, 201);
    tenantB = bootB.data;

    // Refresh token rotation + reuse detection
    const rot1 = await jsonReq(baseUrl, '/api/v1/auth/refresh', {
      method: 'POST',
      body: {
        organisationSlug: 'grace-convocation',
        refreshToken: tenantA.refreshToken
      }
    });
    assert.equal(rot1.status, 201);

    // Replay consumed refresh token -> revokes entire token family!
    const replayOld = await jsonReq(baseUrl, '/api/v1/auth/refresh', {
      method: 'POST',
      body: {
        organisationSlug: 'grace-convocation',
        refreshToken: tenantA.refreshToken
      }
    });
    assert.equal(replayOld.status, 401);

    // Even the newly rotated token in that family must now be rejected!
    const familyRevokedCheck = await jsonReq(baseUrl, '/api/v1/auth/refresh', {
      method: 'POST',
      body: {
        organisationSlug: 'grace-convocation',
        refreshToken: rot1.data.refreshToken
      }
    });
    assert.equal(familyRevokedCheck.status, 401);

    // Enroll TOTP MFA for Owner A & verify same-step code replay is blocked
    ownerAMfa = await enrollAndEnableTotp(baseUrl, tenantA.accessToken);
    const usedCode = computeTotpCode(ownerAMfa.secret, Math.floor(Date.now() / 30_000) - 1);
    const replayedStepUp = await jsonReq(baseUrl, '/api/v1/auth/mfa/step-up', {
      method: 'POST',
      token: tenantA.accessToken,
      body: { totpCode: usedCode, purpose: 'budget:approve' }
    });
    assert.equal(replayedStepUp.status, 401);

    // Provision Department Staff & Executive Viewer
    const staffSpecs = [
      {
        fullName: 'Dr. Amaka Obi',
        email: 'medical@grace.org',
        orgRole: 'DEPARTMENT_STAFF',
        departmentMemberships: [{ departmentCode: 'MEDICAL', departmentRole: 'DEPT_HEAD' }]
      },
      {
        fullName: 'Deacon Tunde Bakare',
        email: 'welfare@grace.org',
        orgRole: 'DEPARTMENT_STAFF',
        departmentMemberships: [{ departmentCode: 'WELFARE', departmentRole: 'DEPT_HEAD' }]
      },
      {
        fullName: 'Ambassador Kemi',
        email: 'protocol@grace.org',
        orgRole: 'DEPARTMENT_STAFF',
        departmentMemberships: [{ departmentCode: 'PROTOCOL', departmentRole: 'DEPT_HEAD' }]
      },
      {
        fullName: 'Chief Marshal Musa',
        email: 'security@grace.org',
        orgRole: 'DEPARTMENT_STAFF',
        departmentMemberships: [{ departmentCode: 'SECURITY', departmentRole: 'DEPT_HEAD' }]
      },
      {
        fullName: 'Elder Trustee Segun',
        email: 'trustee@grace.org',
        orgRole: 'EXECUTIVE_VIEWER',
        departmentMemberships: []
      }
    ];

    for (const sp of staffSpecs) {
      const cr = await jsonReq(baseUrl, '/api/v1/auth/staff', {
        method: 'POST',
        token: tenantA.accessToken,
        body: { ...sp, password: 'StaffStrongPassword#2026!' }
      });
      assert.equal(cr.status, 201);
    }

    const loginStaff = async (email) => {
      const r = await jsonReq(baseUrl, '/api/v1/auth/login', {
        method: 'POST',
        body: {
          organisationSlug: 'grace-convocation',
          email,
          password: 'StaffStrongPassword#2026!'
        }
      });
      assert.equal(r.status, 201);
      return r.data.accessToken;
    };

    medicalToken = await loginStaff('medical@grace.org');
    welfareToken = await loginStaff('welfare@grace.org');
    protocolToken = await loginStaff('protocol@grace.org');
    securityToken = await loginStaff('security@grace.org');
    executiveViewerToken = await loginStaff('trustee@grace.org');

    protocolMfa = await enrollAndEnableTotp(baseUrl, protocolToken);
    securityMfa = await enrollAndEnableTotp(baseUrl, securityToken);
  });

  // ==========================================================================
  // 2. Multi-Venue Facilities, Convention Launch & Cross-Tenant RLS Zero-Leakage
  // ==========================================================================
  let mainAuditoriumId;
  let hostelVenueId;
  let hostelRoomId;
  let eventA;
  let session1Id;

  await t.test('2. Cross-tenant PostgreSQL FORCE RLS blocks Tenant B across all facilities and events', async () => {
    const v1 = await jsonReq(baseUrl, '/api/v1/org/venues', {
      method: 'POST',
      token: tenantA.accessToken,
      body: {
        name: 'Glory Arena Main Auditorium',
        code: 'AUD-MAIN',
        category: 'AUDITORIUM',
        campusName: 'Camp City',
        capacity: 50000
      }
    });
    assert.equal(v1.status, 201);
    mainAuditoriumId = v1.data.id;

    const v2 = await jsonReq(baseUrl, '/api/v1/org/venues', {
      method: 'POST',
      token: tenantA.accessToken,
      body: {
        name: 'Cedar Delegates Hostel',
        code: 'HOSTEL-CEDAR',
        category: 'HOSTEL',
        campusName: 'Camp City',
        capacity: 600
      }
    });
    assert.equal(v2.status, 201);
    hostelVenueId = v2.data.id;

    const room = await jsonReq(baseUrl, '/api/v1/org/hostel-rooms', {
      method: 'POST',
      token: tenantA.accessToken,
      body: {
        venueId: hostelVenueId,
        roomLabel: 'Cedar-A101',
        genderAllocation: 'FEMALE',
        bedCapacity: 2,
        isAccessible: true
      }
    });
    assert.equal(room.status, 201);
    hostelRoomId = room.data.id;

    const ev = await jsonReq(baseUrl, '/api/v1/events', {
      method: 'POST',
      token: tenantA.accessToken,
      body: {
        name: 'Holy Convocation 2026',
        slug: 'holy-convocation-2026',
        theme: 'Light & Revival',
        startDate: '2026-12-18',
        endDate: '2026-12-22',
        expectedAttendance: 40000,
        venueIds: [mainAuditoriumId, hostelVenueId]
      }
    });
    assert.equal(ev.status, 201);
    eventA = ev.data;

    const sess = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/sessions`, {
      method: 'POST',
      token: tenantA.accessToken,
      body: {
        title: 'Opening Plenary Service',
        sessionDate: '2026-12-18',
        dayNumber: 1,
        period: 'EVENING',
        venueId: mainAuditoriumId,
        startsAtIso: '2026-12-18T18:00:00.000Z',
        endsAtIso: '2026-12-18T21:30:00.000Z'
      }
    });
    assert.equal(sess.status, 201);
    session1Id = sess.data.id;

    // Tenant B sees 0 venues & 0 events
    const bVenues = await jsonReq(baseUrl, '/api/v1/org/venues', { token: tenantB.accessToken });
    assert.equal(bVenues.status, 200);
    assert.equal(bVenues.data.length, 0);

    const bEvents = await jsonReq(baseUrl, '/api/v1/events', { token: tenantB.accessToken });
    assert.equal(bEvents.status, 200);
    assert.equal(bEvents.data.length, 0);

    // Tenant B cannot register delegates or sync offline mutations into Tenant A's event
    const bInject = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/delegates`, {
      method: 'POST',
      token: tenantB.accessToken,
      body: {
        fullName: 'Intruder',
        phone: '+2348099999999',
        gender: 'MALE',
        branchOrChurch: 'Intruder Branch',
        category: 'DELEGATE'
      }
    });
    assert.equal(bInject.status, 404);
  });

  // ==========================================================================
  // 3. Public Branded Registration Portal, VIP Step-Up MFA & Protocol Privacy
  // ==========================================================================
  let groupDelegates;
  let vipDelegate;

  await t.test('3. Public portal group registration, unapproved VIP gate block, single-use Step-Up MFA & Protocol RLS', async () => {
    const portalMeta = await jsonReq(
      baseUrl,
      '/api/v1/public/portal/grace-convocation/holy-convocation-2026'
    );
    assert.equal(portalMeta.status, 200);
    assert.equal(portalMeta.data.primaryColorHex, '#0f766e');

    const grp = await jsonReq(
      baseUrl,
      '/api/v1/public/portal/grace-convocation/holy-convocation-2026/register-group',
      {
        method: 'POST',
        body: {
          branchOrChurch: 'Lagos Mainland Branch',
          coordinatorName: 'Elder Femi',
          coordinatorPhone: '+2348021110000',
          delegates: [
            {
              fullName: 'Sister Esther Okafor',
              phone: '+2348030001111',
              gender: 'FEMALE',
              branchOrChurch: 'Lagos Mainland Branch',
              category: 'DELEGATE',
              requiresAccommodation: true
            },
            {
              fullName: 'Sister Zainab Bello',
              phone: '+2348030002222',
              gender: 'FEMALE',
              branchOrChurch: 'Lagos Mainland Branch',
              category: 'DELEGATE',
              requiresAccommodation: true
            },
            {
              fullName: 'Sister Ngozi Nwachukwu',
              phone: '+2348030003333',
              gender: 'FEMALE',
              branchOrChurch: 'Lagos Mainland Branch',
              category: 'DELEGATE',
              requiresAccommodation: true
            }
          ]
        }
      }
    );
    assert.equal(grp.status, 201);
    assert.equal(grp.data.registeredCount, 3);
    groupDelegates = grp.data.delegates;

    // Public VIP registration enters PENDING_PROTOCOL_REVIEW
    const vipReg = await jsonReq(
      baseUrl,
      '/api/v1/public/portal/grace-convocation/holy-convocation-2026/register',
      {
        method: 'POST',
        body: {
          fullName: 'Archbishop Samuel',
          phone: '+2348055551111',
          gender: 'MALE',
          branchOrChurch: 'National Guest Delegation',
          category: 'VIP'
        }
      }
    );
    assert.equal(vipReg.status, 201);
    assert.equal(vipReg.data.accreditationStatus, 'PENDING_PROTOCOL_REVIEW');
    vipDelegate = vipReg.data;

    // Attempting gate check-in before Protocol approval MUST fail with 403
    const prematureCheckin = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/attendance/checkin`,
      {
        method: 'POST',
        token: protocolToken,
        body: {
          qrToken: vipDelegate.qrToken,
          sessionId: session1Id,
          venueId: mainAuditoriumId
        }
      }
    );
    assert.equal(prematureCheckin.status, 403);

    // Protocol VIP accreditation WITHOUT step-up MFA fails with 403
    const noStepUp = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/delegates/${vipDelegate.delegateId}/vip-accredit`,
      {
        method: 'POST',
        token: protocolToken,
        body: {
          accreditationStatus: 'APPROVED',
          protocolClearanceLevel: 'PLATFORM_CLERGY',
          protocolConfidentialNote: 'Armoured convoy arrival Gate 4 at 17:30'
        }
      }
    );
    assert.equal(noStepUp.status, 403);

    // Mint single-use Step-Up MFA token and approve VIP
    const vipStepUp = await mintStepUp(baseUrl, protocolToken, protocolMfa, 'protocol:vip_accredit');
    const approvedVip = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/delegates/${vipDelegate.delegateId}/vip-accredit`,
      {
        method: 'POST',
        token: protocolToken,
        stepUpToken: vipStepUp,
        body: {
          accreditationStatus: 'APPROVED',
          protocolClearanceLevel: 'PLATFORM_CLERGY',
          protocolConfidentialNote: 'Armoured convoy arrival Gate 4 at 17:30'
        }
      }
    );
    assert.equal(approvedVip.status, 201);

    // Replaying consumed jti Step-Up token MUST be rejected!
    const replayStepUp = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/delegates/${vipDelegate.delegateId}/vip-accredit`,
      {
        method: 'POST',
        token: protocolToken,
        stepUpToken: vipStepUp,
        body: {
          accreditationStatus: 'APPROVED',
          protocolClearanceLevel: 'PLATFORM_CLERGY'
        }
      }
    );
    assert.equal(replayStepUp.status, 403);

    // Protocol Head can read decrypted confidential itinerary note, but ORG_OWNER cannot!
    const protoRead = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/delegates/${vipDelegate.delegateId}/protocol-notes`,
      { token: protocolToken }
    );
    assert.equal(protoRead.status, 200);
    assert.equal(protoRead.data.securityItineraryNote, 'Armoured convoy arrival Gate 4 at 17:30');

    const ownerBlockedProto = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/delegates/${vipDelegate.delegateId}/protocol-notes`,
      { token: tenantA.accessToken }
    );
    assert.equal(ownerBlockedProto.status, 403);

    // Printable SVG badge pass works
    const svgRes = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/badges/${vipDelegate.badgeId}/svg`,
      { token: protocolToken }
    );
    assert.equal(svgRes.status, 200);
    assert.match(svgRes.data.svg, /<svg /);
    assert.match(svgRes.data.svg, /VIP PROTOCOL ACCREDITED/);
  });

  // ==========================================================================
  // 4. Principle #2 & #4: Department Privacy RLS vs Executive Aggregated Rollups
  // ==========================================================================
  await t.test('4. PostgreSQL FORCE RLS blocks Executive & cross-dept raw SELECT on Medical/Welfare while preserving aggregated rollups', async () => {
    // MEDICAL Head records confidential clinical case
    const medCase = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/medical/cases`, {
      method: 'POST',
      token: medicalToken,
      body: {
        venueId: mainAuditoriumId,
        severity: 'CRITICAL',
        dispatchZoneSummary: 'Main Auditorium Section C Row 12',
        patientFullName: 'Deaconess Ruth Adebayo',
        patientAgeGroup: 'SENIOR',
        clinicalTriageNotes: 'Hypertensive crisis BP 195/115, sublingual treatment administered'
      }
    });
    assert.equal(medCase.status, 201);

    // WELFARE Head records confidential hardship case
    const welCase = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/welfare/confidential-requests`,
      {
        method: 'POST',
        token: welfareToken,
        body: {
          requestCategory: 'EMERGENCY_TRAVEL_AID',
          beneficiaryName: 'Brother Jonah Osei',
          beneficiaryPhone: '+2348067778888',
          confidentialCaseNotes: 'Stranded delegation return fare assistance after flood loss',
          approvedReliefAmountMinor: 4500000
        }
      }
    );
    assert.equal(welCase.status, 201);

    // MEDICAL Head reads Medical cases cleanly, blocked from Welfare cases
    const medList = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/medical/cases`, {
      token: medicalToken
    });
    assert.equal(medList.status, 200);
    assert.equal(medList.data.length, 1);
    assert.equal(medList.data[0].patientFullName, 'Deaconess Ruth Adebayo');

    const medReadsWelfare = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/welfare/confidential-requests`,
      { token: medicalToken }
    );
    assert.equal(medReadsWelfare.status, 403);

    // WELFARE Head reads Welfare cases cleanly, blocked from Medical cases
    const welList = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/welfare/confidential-requests`,
      { token: welfareToken }
    );
    assert.equal(welList.status, 200);
    assert.equal(welList.data.length, 1);
    assert.equal(welList.data[0].beneficiaryName, 'Brother Jonah Osei');

    const welReadsMedical = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/medical/cases`, {
      token: welfareToken
    });
    assert.equal(welReadsMedical.status, 403);

    // ORG_OWNER and EXECUTIVE_VIEWER are blocked from BOTH confidential raw endpoints!
    for (const leaderTok of [tenantA.accessToken, executiveViewerToken]) {
      const mRes = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/medical/cases`, {
        token: leaderTok
      });
      assert.equal(mRes.status, 403);
      const wRes = await jsonReq(
        baseUrl,
        `/api/v1/events/${eventA.id}/welfare/confidential-requests`,
        { token: leaderTok }
      );
      assert.equal(wRes.status, 403);
    }

    // Prove directly at PostgreSQL storage engine level (`convocation_app` with NOBYPASSRLS):
    // Even with valid WORKSPACE session for ORG_OWNER of Tenant A, PostgreSQL FORCE RLS returns 0 rows!
    const dbClient = await rawAppPool.connect();
    try {
      await dbClient.query('BEGIN');
      await dbClient.query("SELECT set_config('app.mode', 'WORKSPACE', true)");
      await dbClient.query('SELECT set_config($1, $2, true)', [
        'app.tenant_id',
        tenantA.organisation.id
      ]);
      await dbClient.query('SELECT set_config($1, $2, true)', ['app.user_id', tenantA.user.id]);
      await dbClient.query("SELECT set_config('app.org_role', 'ORG_OWNER', true)");
      await dbClient.query("SELECT set_config('app.departments', '', true)");

      const medSql = await dbClient.query('SELECT * FROM medical_confidential_cases');
      assert.equal(medSql.rowCount, 0, 'FORCE RLS must hide medical_confidential_cases from ORG_OWNER');

      const welSql = await dbClient.query('SELECT * FROM welfare_confidential_requests');
      assert.equal(welSql.rowCount, 0, 'FORCE RLS must hide welfare_confidential_requests from ORG_OWNER');

      const protoSql = await dbClient.query('SELECT * FROM protocol_confidential_notes');
      assert.equal(protoSql.rowCount, 0, 'FORCE RLS must hide protocol_confidential_notes from ORG_OWNER');

      await dbClient.query('COMMIT');
    } finally {
      dbClient.release();
    }

    // Verify at-rest encryption in raw admin table inspection (no plaintext PII stored)
    const rawCipherCheck = await rawAdminVerifyPool.query(
      'SELECT patient_name_ciphertext, clinical_triage_ciphertext FROM medical_confidential_cases'
    );
    assert.equal(rawCipherCheck.rowCount, 1);
    assert.equal(
      rawCipherCheck.rows[0].patient_name_ciphertext.includes('Ruth'),
      false
    );
    assert.match(rawCipherCheck.rows[0].patient_name_ciphertext, /^v1\./);

    // Executive Viewer still receives consolidated non-PII rollups!
    const cmd = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/command-centre`, {
      token: executiveViewerToken
    });
    assert.equal(cmd.status, 200);
    assert.equal(cmd.data.medicalDispatchBoard.length, 1);
    assert.equal(
      cmd.data.medicalDispatchBoard[0].dispatchZoneSummary,
      'Main Auditorium Section C Row 12'
    );
    assert.equal(
      JSON.stringify(cmd.data.medicalDispatchBoard).includes('Ruth'),
      false
    );
    assert.equal(cmd.data.privacySafeConfidentialRollups.medical.totalCases, 1);
    assert.equal(cmd.data.privacySafeConfidentialRollups.confidentialWelfare.totalRequests, 1);
    assert.equal(
      cmd.data.privacySafeConfidentialRollups.confidentialWelfare.approvedReliefAmountMinor,
      4500000
    );
  });

  // ==========================================================================
  // 5. Offline-First Ed25519 Manifest, Forged QR Defense, Replay & Anti-Double-Dip
  // ==========================================================================
  let mealItemId;

  await t.test('5. Offline Ed25519 verification, forged badge rejection, idempotent replay & anti-double-dip meal sync', async () => {
    // Stock meal packs
    const stock = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/welfare/inventory`, {
      method: 'POST',
      token: welfareToken,
      body: {
        skuCode: 'MEAL-DAY1-EVE',
        itemName: 'Day 1 Evening Meal Pack',
        category: 'MEAL_PACK',
        unitLabel: 'packs',
        initialQuantity: 100
      }
    });
    assert.equal(stock.status, 201);
    mealItemId = stock.data.id;

    // Download offline field manifest (zero secret material — public SPKI key only)
    const manifestRes = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/offline/manifest`,
      { token: tenantA.accessToken }
    );
    assert.equal(manifestRes.status, 200);
    const spki = manifestRes.data.badgePublicKeySpkiBase64;

    const esther = groupDelegates[0];
    const offlineVerified = verifyQrBadgeToken(esther.qrToken, spki);
    assert.equal(offlineVerified.valid, true);

    // Tamper QR token payload
    const parts = esther.qrToken.split('.');
    const tamperedPayload = Buffer.from(
      JSON.stringify({ ...offlineVerified.claims, cat: 'VIP' })
    ).toString('base64url');
    const forgedToken = `CV1.${tamperedPayload}.${parts[2]}`;
    assert.equal(verifyQrBadgeToken(forgedToken, spki).valid, false);

    const mutValidCheckin = randomUUID();
    const mutForgedCheckin = randomUUID();
    const mutMealGate1 = randomUUID();
    const mutMealGate2DoubleDip = randomUUID();
    const mutOfflineIncident = randomUUID();
    const mutFutureClockSkew = randomUUID();

    const tMinus5m = new Date(Date.now() - 5 * 60_000).toISOString();
    const tMinus4m = new Date(Date.now() - 4 * 60_000).toISOString();
    const tMinus3m = new Date(Date.now() - 3 * 60_000).toISOString();
    const tMinus2m = new Date(Date.now() - 2 * 60_000).toISOString();
    const tPlus2h = new Date(Date.now() + 2 * 3600_000).toISOString();

    const syncPayload = {
      mutations: [
        {
          clientMutationId: mutValidCheckin,
          mutationType: 'ATTENDANCE_CHECKIN',
          deviceLabel: 'Gate-1-Offline-Scanner',
          clientRecordedAt: tMinus5m,
          qrToken: esther.qrToken,
          sessionId: session1Id,
          venueId: mainAuditoriumId,
          gateLabel: 'NORTH-GATE-1'
        },
        {
          clientMutationId: mutForgedCheckin,
          mutationType: 'ATTENDANCE_CHECKIN',
          deviceLabel: 'Gate-1-Offline-Scanner',
          clientRecordedAt: tMinus4m,
          qrToken: forgedToken,
          sessionId: session1Id,
          venueId: mainAuditoriumId,
          gateLabel: 'NORTH-GATE-1'
        },
        {
          clientMutationId: mutMealGate1,
          mutationType: 'WELFARE_DISTRIBUTION',
          deviceLabel: 'Dining-Station-A',
          clientRecordedAt: tMinus3m,
          inventoryItemId: mealItemId,
          qrToken: esther.qrToken,
          distributionWindow: 'DAY1_DINNER',
          quantity: 1,
          venueId: mainAuditoriumId
        },
        {
          clientMutationId: mutMealGate2DoubleDip,
          mutationType: 'WELFARE_DISTRIBUTION',
          deviceLabel: 'Dining-Station-B',
          clientRecordedAt: tMinus2m,
          inventoryItemId: mealItemId,
          qrToken: esther.qrToken,
          distributionWindow: 'DAY1_DINNER',
          quantity: 1,
          venueId: mainAuditoriumId
        },
        {
          clientMutationId: mutOfflineIncident,
          mutationType: 'FIELD_INCIDENT_LOG',
          deviceLabel: 'Marshal-Handheld-03',
          clientRecordedAt: tMinus2m,
          category: 'POWER_UTILITY',
          severity: 'MEDIUM',
          venueId: mainAuditoriumId,
          title: 'Overflow Tent Lighting Flicker',
          operationalSummary: 'Switched to backup generator line B within 40 seconds'
        },
        {
          clientMutationId: mutFutureClockSkew,
          mutationType: 'ATTENDANCE_CHECKIN',
          deviceLabel: 'Tampered-Clock-Scanner',
          clientRecordedAt: tPlus2h,
          qrToken: groupDelegates[1].qrToken,
          sessionId: session1Id,
          venueId: mainAuditoriumId,
          gateLabel: 'NORTH-GATE-1'
        }
      ]
    };

    const sync1 = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/offline/sync`, {
      method: 'POST',
      token: tenantA.accessToken,
      body: syncPayload
    });
    assert.equal(sync1.status, 201);
    const outcomes = Object.fromEntries(
      sync1.data.receipts.map((r) => [r.clientMutationId, r.outcome])
    );
    assert.equal(outcomes[mutValidCheckin], 'APPLIED');
    assert.equal(outcomes[mutForgedCheckin], 'REJECTED_INVALID_BADGE');
    assert.equal(outcomes[mutMealGate1], 'APPLIED');
    assert.equal(outcomes[mutMealGate2DoubleDip], 'CONFLICT_DUPLICATE');
    assert.equal(outcomes[mutOfflineIncident], 'APPLIED');
    assert.equal(outcomes[mutFutureClockSkew], 'REJECTED_STOCK_OR_RULE');

    // Replay exact same batch -> strictly IDEMPOTENT_REPLAY without altering stock
    const sync2 = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/offline/sync`, {
      method: 'POST',
      token: tenantA.accessToken,
      body: syncPayload
    });
    assert.equal(sync2.status, 201);
    for (const r of sync2.data.receipts) {
      assert.equal(r.outcome, 'IDEMPOTENT_REPLAY');
    }

    const invCheck = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/welfare/inventory`, {
      token: welfareToken
    });
    assert.equal(invCheck.data[0].remainingQuantity, 99);
  });

  // ==========================================================================
  // 6. Capacity Safety, Command Board, Budgets, Duplication & WORM Audit Chain
  // ==========================================================================
  await t.test('6. Hostel bed capacity lock, Command status board, Step-Up budget/broadcast, Convention cloning & WORM audit chain', async () => {
    // 3 accommodation requests were created by group registration; room Cedar-A101 has bedCapacity = 2
    const accReqs = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/accommodation/requests`,
      { token: tenantA.accessToken }
    );
    assert.equal(accReqs.status, 200);
    assert.equal(accReqs.data.length, 3);

    const alloc1 = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/accommodation/allocate`,
      {
        method: 'POST',
        token: tenantA.accessToken,
        body: { requestId: accReqs.data[0].id, roomId: hostelRoomId }
      }
    );
    assert.equal(alloc1.status, 201);

    const alloc2 = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/accommodation/allocate`,
      {
        method: 'POST',
        token: tenantA.accessToken,
        body: { requestId: accReqs.data[1].id, roomId: hostelRoomId }
      }
    );
    assert.equal(alloc2.status, 201);

    // 3rd allocation into 2-bed room MUST fail with 409 Conflict!
    const allocOverflow = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/accommodation/allocate`,
      {
        method: 'POST',
        token: tenantA.accessToken,
        body: { requestId: accReqs.data[2].id, roomId: hostelRoomId }
      }
    );
    assert.equal(allocOverflow.status, 409);

    // Standing Volunteer registration, verification, deployment & duty shift
    const vol = await jsonReq(baseUrl, '/api/v1/volunteers', {
      method: 'POST',
      token: tenantA.accessToken,
      body: {
        fullName: 'Brother Gideon Danjuma',
        phone: '+2348071234567',
        homeBranchOrChurch: 'Abuja Central Branch',
        primarySkill: 'Logistics & Crowd Control',
        preferredDepartment: 'REGISTRATION',
        emergencyContactName: 'Sarah Danjuma',
        emergencyContactPhone: '+2348077654321',
        emergencyContactRelation: 'Wife'
      }
    });
    assert.equal(vol.status, 201);

    await jsonReq(baseUrl, `/api/v1/volunteers/${vol.data.id}/verify`, {
      method: 'PATCH',
      token: tenantA.accessToken,
      body: { verificationStatus: 'VERIFIED' }
    });

    const dep = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/volunteers/deploy`, {
      method: 'POST',
      token: tenantA.accessToken,
      body: {
        volunteerId: vol.data.id,
        departmentCode: 'REGISTRATION',
        teamName: 'North Gate Accreditation',
        roleTitle: 'Team Leader',
        isTeamLeader: true
      }
    });
    assert.equal(dep.status, 201);

    const shift = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/shifts`, {
      method: 'POST',
      token: tenantA.accessToken,
      body: {
        departmentCode: 'REGISTRATION',
        teamName: 'North Gate Accreditation',
        venueId: mainAuditoriumId,
        shiftTitle: 'Evening Plenary Gate Shift',
        shiftDate: '2026-12-18',
        startsAtIso: '2026-12-18T16:00:00.000Z',
        endsAtIso: '2026-12-18T20:00:00.000Z',
        requiredHeadcount: 10,
        assignedDeploymentIds: [dep.data.deploymentId]
      }
    });
    assert.equal(shift.status, 201);

    await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/shifts/${shift.data.id}/clock-in`,
      {
        method: 'POST',
        token: tenantA.accessToken,
        body: { deploymentId: dep.data.deploymentId, status: 'CHECKED_IN' }
      }
    );

    // Update Command Centre Department Statuses matching PDF page 3
    for (const [deptCode, status, headline] of [
      ['REGISTRATION', 'OPERATIONAL', 'All scanners active'],
      ['TRANSPORTATION', 'OPERATIONAL', 'Convoys on schedule'],
      ['MEDICAL', 'OPERATIONAL', 'Triage posts staffed'],
      ['ACCOMMODATION', 'ATTENTION_REQUIRED', 'Cedar block nearing 100% occupancy'],
      ['WELFARE', 'OPERATIONAL', 'Evening meal packs ready']
    ]) {
      const up = await jsonReq(
        baseUrl,
        `/api/v1/events/${eventA.id}/command-centre/department-status`,
        {
          method: 'PUT',
          token: tenantA.accessToken,
          body: { departmentCode: deptCode, status, headline, activeHeadcount: 30, openBlockersCount: 0 }
        }
      );
      assert.equal(up.status, 200);
    }

    // Metered Emergency SMS Broadcast via Security Head Step-Up MFA
    const bcStepUp = await mintStepUp(baseUrl, securityToken, securityMfa, 'command:broadcast');
    const bc = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/emergency-broadcasts`,
      {
        method: 'POST',
        token: securityToken,
        stepUpToken: bcStepUp,
        body: {
          channel: 'SMS',
          audienceScope: 'ALL_TEAM_LEADERS',
          recipientCount: 120,
          messageBody: 'Gate 2 overflow lane now open for incoming branch buses.'
        }
      }
    );
    assert.equal(bc.status, 201);
    assert.equal(bc.data.smsCreditsConsumed, 120);

    // Budget Line + Expenditure + Step-Up MFA Approval
    const bud = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/budgets`, {
      method: 'POST',
      token: tenantA.accessToken,
      body: {
        departmentCode: 'WELFARE',
        lineTitle: 'Delegate Catering & Water',
        currencyCode: 'NGN',
        allocatedAmountMinor: 500_000_00
      }
    });
    assert.equal(bud.status, 201);

    const exp = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/expenditures`, {
      method: 'POST',
      token: welfareToken,
      body: {
        budgetLineId: bud.data.id,
        vendorOrPayee: ' Bethel Bulk Kitchens Ltd',
        description: 'Day 1 Meal Packs Supply',
        amountMinor: 150_000_00,
        receiptReference: 'INV-8821'
      }
    });
    assert.equal(exp.status, 201);

    const budgetStepUp = await mintStepUp(baseUrl, tenantA.accessToken, ownerAMfa, 'budget:approve');
    const appExp = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/expenditures/${exp.data.id}/approve`,
      {
        method: 'POST',
        token: tenantA.accessToken,
        stepUpToken: budgetStepUp,
        body: { approvalStatus: 'APPROVED', reviewNote: 'Verified against delivery manifest' }
      }
    );
    assert.equal(appExp.status, 201);

    // Reusable Convention Duplication (Step-Up MFA required)
    const dupStepUp = await mintStepUp(baseUrl, tenantA.accessToken, ownerAMfa, 'event:duplicate');
    const cloned = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/duplicate`, {
      method: 'POST',
      token: tenantA.accessToken,
      stepUpToken: dupStepUp,
      body: {
        newName: 'Easter Convocation 2027',
        newSlug: 'easter-convocation-2027',
        newStartDate: '2027-03-26',
        newEndDate: '2027-03-30',
        copySessions: true,
        copyBudgetLines: true,
        copyShiftTemplates: true,
        copyWelfareSupplyPlan: true
      }
    });
    assert.equal(cloned.status, 201);
    assert.notEqual(cloned.data.badgePublicKeySpki, eventA.badgePublicKeySpki);
    assert.deepEqual(cloned.data.copiedSummary, {
      sessions: 1,
      shiftTemplates: 1,
      budgetLines: 1,
      welfareSupplyItems: 1
    });

    // Verify Executive Report & HMAC-SHA256 Audit Chain Integrity + WORM immutability
    const execReport = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/executive-report`,
      { token: executiveViewerToken }
    );
    assert.equal(execReport.status, 200);
    assert.equal(execReport.data.auditLedgerIntegrity.chainValid, true);
    assert.ok(execReport.data.auditLedgerIntegrity.totalAuditEvents >= 15);
    assert.equal(execReport.data.financialAccountability.totalApprovedSpendMinor, 150_000_00);
    assert.equal(execReport.data.volunteerPerformance.fulfillmentRatePercent, 100);

    // Prove WORM append-only protection blocks convocation_app from mutating or deleting audit_events
    await assert.rejects(
      () => rawAppPool.query('DELETE FROM audit_events'),
      /permission denied/i
    );
    await assert.rejects(
      () => rawAppPool.query('DELETE FROM offline_sync_receipts'),
      /permission denied/i
    );
  });

  // ==========================================================================
  // 7. Post-Audit Hardening Regressions (MFA Overwrite, Role Escalation, VIP Offline/Welfare Bypass, FK IDORs & Ceilings)
  // ==========================================================================
  await t.test('7. Security audit regressions: active MFA overwrite block, ORG_ADMIN role escalation block, unapproved VIP offline/welfare/SVG block, gender/venue guards & budget ceiling', async () => {
    // 7a. Active TOTP MFA cannot be overwritten/disabled via /mfa/setup without currentTotpCode
    const hijackMfa = await jsonReq(baseUrl, '/api/v1/auth/mfa/setup', {
      method: 'POST',
      token: tenantA.accessToken,
      body: {}
    });
    assert.equal(hijackMfa.status, 403);

    // 7b. ORG_ADMIN cannot escalate to ORG_OWNER when creating staff
    const createAdmin = await jsonReq(baseUrl, '/api/v1/auth/staff', {
      method: 'POST',
      token: tenantA.accessToken,
      body: {
        fullName: 'Admin Helper',
        email: 'adminhelper@grace.org',
        password: 'StaffStrongPassword#2026!',
        orgRole: 'ORG_ADMIN',
        departmentMemberships: []
      }
    });
    assert.equal(createAdmin.status, 201);
    const adminLogin = await jsonReq(baseUrl, '/api/v1/auth/login', {
      method: 'POST',
      body: {
        organisationSlug: 'grace-convocation',
        email: 'adminhelper@grace.org',
        password: 'StaffStrongPassword#2026!'
      }
    });
    assert.equal(adminLogin.status, 201);

    const escalateAttempt = await jsonReq(baseUrl, '/api/v1/auth/staff', {
      method: 'POST',
      token: adminLogin.data.accessToken,
      body: {
        fullName: 'Rogue Owner',
        email: 'rogueowner@grace.org',
        password: 'StaffStrongPassword#2026!',
        orgRole: 'ORG_OWNER',
        departmentMemberships: []
      }
    });
    assert.equal(escalateAttempt.status, 403);

    // 7c. Unapproved self-registered VIP is blocked across printable SVG, online welfare, and offline sync!
    const unapprovedVip = await jsonReq(
      baseUrl,
      '/api/v1/public/portal/grace-convocation/holy-convocation-2026/register',
      {
        method: 'POST',
        body: {
          fullName: 'Unverified Self-Claimed VIP',
          phone: '+2348090001234',
          gender: 'MALE',
          branchOrChurch: 'Unknown Branch',
          category: 'VIP',
          requiresAccommodation: true
        }
      }
    );
    assert.equal(unapprovedVip.status, 201);
    assert.equal(unapprovedVip.data.accreditationStatus, 'PENDING_PROTOCOL_REVIEW');

    const blockedSvg = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/badges/${unapprovedVip.data.badgeId}/svg`,
      { token: protocolToken }
    );
    assert.equal(blockedSvg.status, 403);

    const blockedWelfareOnline = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/welfare/distribute`,
      {
        method: 'POST',
        token: welfareToken,
        body: {
          inventoryItemId: mealItemId,
          qrToken: unapprovedVip.data.qrToken,
          distributionWindow: 'DAY1_DINNER',
          quantity: 1,
          venueId: mainAuditoriumId
        }
      }
    );
    assert.equal(blockedWelfareOnline.status, 403);

    const offlineBypassAttempt = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/offline/sync`,
      {
        method: 'POST',
        token: tenantA.accessToken,
        body: {
          mutations: [
            {
              clientMutationId: randomUUID(),
              mutationType: 'ATTENDANCE_CHECKIN',
              deviceLabel: 'Rogue-Offline-Gate',
              clientRecordedAt: new Date().toISOString(),
              qrToken: unapprovedVip.data.qrToken,
              sessionId: session1Id,
              venueId: mainAuditoriumId,
              gateLabel: 'SIDE-GATE'
            },
            {
              clientMutationId: randomUUID(),
              mutationType: 'WELFARE_DISTRIBUTION',
              deviceLabel: 'Rogue-Offline-Dining',
              clientRecordedAt: new Date().toISOString(),
              inventoryItemId: mealItemId,
              qrToken: unapprovedVip.data.qrToken,
              distributionWindow: 'DAY1_DINNER',
              quantity: 1,
              venueId: mainAuditoriumId
            },
            {
              clientMutationId: randomUUID(),
              mutationType: 'ATTENDANCE_CHECKIN',
              deviceLabel: 'Cross-Event-FK-Probe',
              clientRecordedAt: new Date().toISOString(),
              qrToken: groupDelegates[1].qrToken,
              sessionId: randomUUID(),
              venueId: mainAuditoriumId,
              gateLabel: 'NORTH-GATE'
            }
          ]
        }
      }
    );
    assert.equal(offlineBypassAttempt.status, 201);
    assert.equal(offlineBypassAttempt.data.receipts[0].outcome, 'REJECTED_REVOKED_BADGE');
    assert.equal(offlineBypassAttempt.data.receipts[1].outcome, 'REJECTED_REVOKED_BADGE');
    assert.equal(offlineBypassAttempt.data.receipts[2].outcome, 'REJECTED_STOCK_OR_RULE');

    // 7d. Read-only EXECUTIVE_VIEWER cannot sync VOLUNTEER_SHIFT_CHECKIN offline.
    // An unauthorised mutation is rejected PER ITEM (REJECTED_PERMISSION) rather than
    // failing the whole batch with 403: the write is still refused (security invariant),
    // but one disallowed item can no longer wedge an offline device's outbox — the
    // client can drop the rejected item and drain the rest of its queue.
    const viewerShiftSync = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/offline/sync`,
      {
        method: 'POST',
        token: executiveViewerToken,
        body: {
          mutations: [
            {
              clientMutationId: randomUUID(),
              mutationType: 'VOLUNTEER_SHIFT_CHECKIN',
              deviceLabel: 'Viewer-Probe',
              clientRecordedAt: new Date().toISOString(),
              shiftId: randomUUID(),
              deploymentId: randomUUID()
            }
          ]
        }
      }
    );
    assert.equal(viewerShiftSync.status, 201);
    assert.equal(viewerShiftSync.data.receipts[0].outcome, 'REJECTED_PERMISSION');

    // 7e. Malformed UUID route param returns 400 Bad Request (not 500 PG syntax error)
    const badUuid = await jsonReq(baseUrl, '/api/v1/events/not-a-uuid/delegates', {
      token: tenantA.accessToken
    });
    assert.equal(badUuid.status, 400);

    // 7f. Cannot attach hostel rooms to non-HOSTEL/CAMP venues (e.g. AUDITORIUM)
    const badRoomVenue = await jsonReq(baseUrl, '/api/v1/org/hostel-rooms', {
      method: 'POST',
      token: tenantA.accessToken,
      body: {
        venueId: mainAuditoriumId,
        roomLabel: 'Invalid-Auditorium-Room',
        genderAllocation: 'MALE',
        bedCapacity: 10
      }
    });
    assert.equal(badRoomVenue.status, 400);

    // 7g. Cannot allocate MALE delegate into FEMALE-only hostel room
    const femaleRoom2 = await jsonReq(baseUrl, '/api/v1/org/hostel-rooms', {
      method: 'POST',
      token: tenantA.accessToken,
      body: {
        venueId: hostelVenueId,
        roomLabel: 'Cedar-Female-B202',
        genderAllocation: 'FEMALE',
        bedCapacity: 10
      }
    });
    assert.equal(femaleRoom2.status, 201);

    const allAccReqs = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/accommodation/requests`,
      { token: tenantA.accessToken }
    );
    const maleReq = allAccReqs.data.find((r) => r.delegateId === unapprovedVip.data.delegateId);
    assert.ok(maleReq);
    const genderMismatchAlloc = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/accommodation/allocate`,
      {
        method: 'POST',
        token: tenantA.accessToken,
        body: { requestId: maleReq.id, roomId: femaleRoom2.data.id }
      }
    );
    assert.equal(genderMismatchAlloc.status, 400);

    // 7h. Suspending a deployed volunteer auto-revokes their VOLUNTEER QR badge
    const deps = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/volunteers/deployments`,
      { token: tenantA.accessToken }
    );
    const gideonDep = deps.data[0];
    assert.ok(gideonDep?.qrToken);

    const suspendRes = await jsonReq(
      baseUrl,
      `/api/v1/volunteers/${gideonDep.volunteerId}/verify`,
      {
        method: 'PATCH',
        token: tenantA.accessToken,
        body: { verificationStatus: 'SUSPENDED', verificationNote: 'Conduct review' }
      }
    );
    assert.equal(suspendRes.status, 200);

    const suspendedCheckin = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/attendance/checkin`,
      {
        method: 'POST',
        token: tenantA.accessToken,
        body: {
          qrToken: gideonDep.qrToken,
          sessionId: session1Id,
          venueId: mainAuditoriumId
        }
      }
    );
    assert.equal(suspendedCheckin.status, 403);

    // 7i. Budget ceiling guard rejects expenditure exceeding remaining allocation (350,000 NGN left)
    const budgetsList = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/budgets`, {
      token: tenantA.accessToken
    });
    const overSpendAttempt = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/expenditures`,
      {
        method: 'POST',
        token: welfareToken,
        body: {
          budgetLineId: budgetsList.data[0].id,
          vendorOrPayee: 'Excess Catering Co',
          description: 'Over-budget claim',
          amountMinor: 400_000_00,
          receiptReference: 'INV-OVER-999'
        }
      }
    );
    assert.equal(overSpendAttempt.status, 409);

    // Re-verify audit ledger HMAC chain remains 100% intact after all audit events
    const finalReport = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/executive-report`,
      { token: executiveViewerToken }
    );
    assert.equal(finalReport.status, 200);
    assert.equal(finalReport.data.auditLedgerIntegrity.chainValid, true);
  });
});
