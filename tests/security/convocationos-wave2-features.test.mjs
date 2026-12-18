import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import pg from 'pg';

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

async function jsonReq(baseUrl, path, { method = 'GET', token, body } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers['authorization'] = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

function ymd(date) {
  return date.toISOString().slice(0, 10);
}

test('ConvocationOS Wave 2: safeguarding, bus GPS/ETA, vendors, multi-language, volunteer self-service', async (t) => {
  const pgDataDir = mkdtempSync(join(tmpdir(), 'convocationos-w2-pg-'));
  const pgPort = await getFreePort();
  const apiPort = await getFreePort();
  const appRolePw = 'convocation_wave2_test_pw_2026';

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
  await adminPool.query('CREATE DATABASE convocationos_w2_test;');
  await adminPool.end();

  process.env.PORT = String(apiPort);
  process.env.DATABASE_ADMIN_URL = `postgresql://postgres@127.0.0.1:${pgPort}/convocationos_w2_test`;
  process.env.DATABASE_APP_URL = `postgresql://convocation_app:${appRolePw}@127.0.0.1:${pgPort}/convocationos_w2_test`;
  process.env.DB_APP_ROLE_PASSWORD = appRolePw;
  process.env.CONVOCATION_MASTER_KEK_HEX =
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  process.env.CONVOCATION_AUDIT_HMAC_HEX =
    'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
  process.env.CONVOCATION_JWT_SECRET = 'convocationos-wave2-test-jwt-secret-32-bytes-plus!';

  const { createConvocationApiApp } = await import('../../apps/api/dist/main.js');
  const app = await createConvocationApiApp();
  await app.listen(apiPort, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${apiPort}`;

  t.after(async () => {
    await app.close().catch(() => {});
    try {
      execFileSync(join(PG_BIN, 'pg_ctl'), ['-D', pgDataDir, '-m', 'immediate', 'stop'], {
        stdio: 'ignore'
      });
    } catch {
      /* ignore shutdown race */
    }
    rmSync(pgDataDir, { recursive: true, force: true });
  });

  const now = new Date();
  const startDate = ymd(now);
  const endDate = ymd(new Date(now.getTime() + 4 * 86_400_000));

  let tenantA;
  let tenantB;
  let hallVenueId; // generic venue (no coords)
  let depotVenueId; // destination venue WITH coords
  let eventA;
  let eventAKeyword;

  await t.test('setup: tenants, venues (one geo-located), event', async () => {
    const bootA = await jsonReq(baseUrl, '/api/v1/auth/bootstrap', {
      method: 'POST',
      body: {
        organisationName: 'Covenant Assembly Intl',
        organisationSlug: 'covenant-assembly-w2',
        primaryColorHex: '#0f766e',
        ownerFullName: 'Pastor Ada',
        ownerEmail: 'owner@covenant-w2.org',
        ownerPassword: 'CovenantStrongPassword#2026!'
      }
    });
    assert.equal(bootA.status, 201);
    tenantA = bootA.data;

    const bootB = await jsonReq(baseUrl, '/api/v1/auth/bootstrap', {
      method: 'POST',
      body: {
        organisationName: 'Other Fellowship',
        organisationSlug: 'other-fellowship-w2',
        primaryColorHex: '#1d4ed8',
        ownerFullName: 'Rev Sam',
        ownerEmail: 'owner@other-w2.org',
        ownerPassword: 'OtherStrongPassword#2026!'
      }
    });
    assert.equal(bootB.status, 201);
    tenantB = bootB.data;

    const v1 = await jsonReq(baseUrl, '/api/v1/org/venues', {
      method: 'POST',
      token: tenantA.accessToken,
      body: { name: 'Grand Auditorium', code: 'GRAND-W2', category: 'AUDITORIUM', campusName: 'Main Camp', capacity: 1000 }
    });
    assert.equal(v1.status, 201);
    hallVenueId = v1.data.id;

    const v2 = await jsonReq(baseUrl, '/api/v1/org/venues', {
      method: 'POST',
      token: tenantA.accessToken,
      body: {
        name: 'Bus Depot Terminal',
        code: 'DEPOT-W2',
        category: 'TRANSIT_HUB',
        campusName: 'Main Camp',
        capacity: 500,
        latitude: 6.6,
        longitude: 3.35
      }
    });
    assert.equal(v2.status, 201, `depot venue => ${v2.status} ${JSON.stringify(v2.data)}`);
    depotVenueId = v2.data.id;
    assert.equal(v2.data.latitude, 6.6);

    const ev = await jsonReq(baseUrl, '/api/v1/events', {
      method: 'POST',
      token: tenantA.accessToken,
      body: {
        name: 'Annual Convocation 2026',
        slug: 'annual-convocation-2026-w2',
        startDate,
        endDate,
        expectedAttendance: 5000,
        venueIds: [hallVenueId, depotVenueId]
      }
    });
    assert.equal(ev.status, 201);
    eventA = ev.data;
    eventAKeyword = ev.data.whatsappKeyword;
  });

  let medicalDeploymentId;
  let medicVolunteerSelfToken;

  await t.test('Feature #5: safeguarding clearance gates sensitive-department deployment', async () => {
    // Standing volunteer returns a self-service token to its creator.
    const vol = await jsonReq(baseUrl, '/api/v1/volunteers', {
      method: 'POST',
      token: tenantA.accessToken,
      body: {
        fullName: 'Nurse Joy',
        phone: '+2348030000101',
        homeBranchOrChurch: 'Central Parish',
        primarySkill: 'First Aid',
        preferredDepartment: 'MEDICAL',
        emergencyContactName: 'Kin Joy',
        emergencyContactPhone: '+2348030000102',
        emergencyContactRelation: 'Sibling'
      }
    });
    assert.equal(vol.status, 201);
    assert.ok(vol.data.selfServiceToken && vol.data.selfServiceToken.length >= 16, 'self-service token issued');
    medicVolunteerSelfToken = vol.data.selfServiceToken;
    const volId = vol.data.id;

    const verify = await jsonReq(baseUrl, `/api/v1/volunteers/${volId}/verify`, {
      method: 'PATCH',
      token: tenantA.accessToken,
      body: { verificationStatus: 'VERIFIED' }
    });
    assert.equal(verify.status, 200);

    // Deploying to a sensitive department WITHOUT clearance is blocked.
    const blocked = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/volunteers/deploy`, {
      method: 'POST',
      token: tenantA.accessToken,
      body: { volunteerId: volId, departmentCode: 'MEDICAL', teamName: 'Field Medics' }
    });
    assert.equal(blocked.status, 400, `sensitive deploy without clearance => ${blocked.status}`);
    assert.match(JSON.stringify(blocked.data), /safeguarding/i);

    // CLEARED requires a clearedUntil date.
    const noDate = await jsonReq(baseUrl, `/api/v1/volunteers/${volId}/safeguarding`, {
      method: 'PATCH',
      token: tenantA.accessToken,
      body: { safeguardingStatus: 'CLEARED' }
    });
    assert.equal(noDate.status, 400);

    const clearedUntil = ymd(new Date(now.getTime() + 180 * 86_400_000));
    const cleared = await jsonReq(baseUrl, `/api/v1/volunteers/${volId}/safeguarding`, {
      method: 'PATCH',
      token: tenantA.accessToken,
      body: { safeguardingStatus: 'CLEARED', safeguardingReference: 'DBS-2026-001', clearedUntil }
    });
    assert.equal(cleared.status, 200);

    // Now deployment to MEDICAL succeeds.
    const ok = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/volunteers/deploy`, {
      method: 'POST',
      token: tenantA.accessToken,
      body: { volunteerId: volId, departmentCode: 'MEDICAL', teamName: 'Field Medics' }
    });
    assert.equal(ok.status, 201, `cleared sensitive deploy => ${ok.status} ${JSON.stringify(ok.data)}`);
    medicalDeploymentId = ok.data.deploymentId;

    // A non-sensitive department needs no clearance.
    const vol2 = await jsonReq(baseUrl, '/api/v1/volunteers', {
      method: 'POST',
      token: tenantA.accessToken,
      body: {
        fullName: 'Usher Dan',
        phone: '+2348030000201',
        homeBranchOrChurch: 'Central Parish',
        primarySkill: 'Hospitality',
        preferredDepartment: 'LOGISTICS',
        emergencyContactName: 'Kin Dan',
        emergencyContactPhone: '+2348030000202',
        emergencyContactRelation: 'Parent'
      }
    });
    assert.equal(vol2.status, 201);
    await jsonReq(baseUrl, `/api/v1/volunteers/${vol2.data.id}/verify`, {
      method: 'PATCH',
      token: tenantA.accessToken,
      body: { verificationStatus: 'VERIFIED' }
    });
    const okLogistics = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/volunteers/deploy`, {
      method: 'POST',
      token: tenantA.accessToken,
      body: { volunteerId: vol2.data.id, departmentCode: 'LOGISTICS', teamName: 'Gate Team' }
    });
    assert.equal(okLogistics.status, 201, 'non-sensitive deploy without clearance allowed');

    // The volunteer list exposes safeguarding + self-service token to managers.
    const list = await jsonReq(baseUrl, '/api/v1/volunteers', { token: tenantA.accessToken });
    assert.equal(list.status, 200);
    const medic = list.data.find((v) => v.id === volId);
    assert.equal(medic.safeguardingStatus, 'CLEARED');
    assert.ok(medic.selfServiceToken, 'manager sees self-service token');
  });

  let minorQrToken;
  let guardianQrToken;
  let strangerQrToken;
  let minorDelegateId;

  await t.test('Feature #5: guarded minor check-in requires the registered guardian QR', async () => {
    const mkDelegate = async (fullName, phone) => {
      const r = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/delegates`, {
        method: 'POST',
        token: tenantA.accessToken,
        body: { fullName, phone, gender: 'FEMALE', branchOrChurch: 'Central Parish', category: 'DELEGATE' }
      });
      assert.equal(r.status, 201);
      return r.data;
    };
    const minor = await mkDelegate('Little Esther', '+2348040000001');
    const guardian = await mkDelegate('Mama Esther', '+2348040000002');
    const stranger = await mkDelegate('Unrelated Person', '+2348040000003');
    minorQrToken = minor.qrToken;
    guardianQrToken = guardian.qrToken;
    strangerQrToken = stranger.qrToken;
    minorDelegateId = minor.delegateId;

    // Establish guardianship (guardian proven by signed QR badge).
    const estab = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/child-safety/guardianships`, {
      method: 'POST',
      token: tenantA.accessToken,
      body: { minorDelegateId, guardianQrToken, relationship: 'PARENT' }
    });
    assert.equal(estab.status, 201, `establish guardianship => ${estab.status} ${JSON.stringify(estab.data)}`);

    // Check-IN with the correct guardian QR.
    const movement = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/child-safety/minor-movement`, {
      method: 'POST',
      token: tenantA.accessToken,
      body: { minorQrToken, guardianQrToken, direction: 'IN', venueId: hallVenueId }
    });
    assert.equal(movement.status, 201, `minor movement => ${movement.status} ${JSON.stringify(movement.data)}`);
    assert.equal(movement.data.onSite, true);

    // A DIFFERENT (unrelated) badge cannot collect / check the minor.
    const wrongGuardian = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/child-safety/minor-movement`, {
      method: 'POST',
      token: tenantA.accessToken,
      body: { minorQrToken, guardianQrToken: strangerQrToken, direction: 'OUT', venueId: hallVenueId }
    });
    assert.equal(wrongGuardian.status, 403, 'mismatched guardian QR is rejected');

    // Overview reflects one on-site minor and the cleared medical staff.
    const overview = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/child-safety/overview`, {
      token: tenantA.accessToken
    });
    assert.equal(overview.status, 200);
    assert.equal(overview.data.minors.withGuardianship, 1);
    assert.equal(overview.data.minors.currentlyOnSite, 1);
    assert.equal(overview.data.sensitiveDepartmentStaffing.deployedVolunteers, 1);
    assert.equal(overview.data.sensitiveDepartmentStaffing.currentlyCleared, 1);

    // Cross-tenant cannot read the child-safety overview.
    const cross = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/child-safety/overview`, {
      token: tenantB.accessToken
    });
    assert.equal(cross.status, 404);
  });

  let driverPingToken;
  let busDelegatePhone;

  await t.test('Feature #4 + #16: bus GPS ping drives a live ETA in the delegate language', async () => {
    const departureAt = new Date(now.getTime() + 2 * 3_600_000).toISOString();
    const sched = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/transport/schedules`, {
      method: 'POST',
      token: tenantA.accessToken,
      body: {
        routeTitle: 'Airport Shuttle A',
        vehiclePlateOrCode: 'LAG-123-XY',
        vehicleType: 'COASTER_BUS',
        seatCapacity: 30,
        originLabel: 'Murtala Muhammed Airport',
        destinationVenueId: depotVenueId,
        departureAtIso: departureAt,
        driverName: 'Driver Musa',
        driverPhone: '+2348050000001'
      }
    });
    assert.equal(sched.status, 201);
    driverPingToken = sched.data.driverPingToken;
    assert.ok(driverPingToken && driverPingToken.length >= 16, 'schedule issues a driver ping token');
    const scheduleId = sched.data.id;

    // A Pidgin-speaking delegate on the manifest.
    busDelegatePhone = '+2348060000001';
    const reg = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/delegates`, {
      method: 'POST',
      token: tenantA.accessToken,
      body: {
        fullName: 'Chidi Okonkwo',
        phone: busDelegatePhone,
        gender: 'MALE',
        branchOrChurch: 'Harvest Parish',
        category: 'DELEGATE',
        preferredLanguage: 'PCM'
      }
    });
    assert.equal(reg.status, 201);
    const addPax = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/transport/schedules/${scheduleId}/passengers`,
      {
        method: 'POST',
        token: tenantA.accessToken,
        body: { delegateId: reg.data.delegateId, direction: 'ARRIVAL' }
      }
    );
    assert.equal(addPax.status, 201, `add passenger => ${addPax.status} ${JSON.stringify(addPax.data)}`);

    // Unauthenticated driver ping: bogus token is opaquely rejected.
    const bogus = await jsonReq(baseUrl, '/api/v1/transport/driver-ping', {
      method: 'POST',
      body: { driverToken: 'x'.repeat(24), latitude: 6.5, longitude: 3.35, speedKph: 40 }
    });
    assert.equal(bogus.status, 404);

    // Valid driver ping ~9km south of the depot at 40 km/h.
    const ping = await jsonReq(baseUrl, '/api/v1/transport/driver-ping', {
      method: 'POST',
      body: { driverToken: driverPingToken, latitude: 6.52, longitude: 3.35, speedKph: 40 }
    });
    assert.equal(ping.status, 201, `driver ping => ${ping.status} ${JSON.stringify(ping.data)}`);
    assert.equal(ping.data.accepted, true);

    // Command-centre live map shows the latest fix + a derived ETA.
    const noAuth = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/transport/live-map`);
    assert.equal(noAuth.status, 401);

    const map = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/transport/live-map`, {
      token: tenantA.accessToken
    });
    assert.equal(map.status, 200);
    const run = map.data.runs.find((r) => r.scheduleId === scheduleId);
    assert.ok(run, 'run present on live map');
    assert.equal(run.lastLatitude, 6.52);
    assert.ok(run.distanceKm > 5 && run.distanceKm < 15, `distance ~9km, got ${run.distanceKm}`);
    assert.ok(run.etaMinutes > 0, `eta derived, got ${run.etaMinutes}`);
    assert.ok(run.pingAgeSeconds !== null && run.pingAgeSeconds < 120);

    // WhatsApp BUS reply arrives in Nigerian Pidgin and carries the live ETA.
    const bus = await jsonReq(baseUrl, '/api/v1/whatsapp/inbound', {
      method: 'POST',
      body: { fromPhone: busDelegatePhone, text: `${eventAKeyword} BUS` }
    });
    assert.equal(bus.status, 201);
    assert.equal(bus.data.matched, true);
    assert.equal(bus.data.intent, 'BUS');
    assert.match(bus.data.reply, /E go leave/i, 'reply is in Pidgin');
    assert.match(bus.data.reply, /E go reach in about \d+ min/i, 'reply includes live ETA');
  });

  let vendorId;

  await t.test('Feature #15: vendor accreditation, stall allocation & commission', async () => {
    const create = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/vendors`, {
      method: 'POST',
      token: tenantA.accessToken,
      body: {
        businessName: 'Blessed Bookshop',
        contactName: 'Sister Ruth',
        contactPhone: '+2348090000001',
        category: 'BOOKS_AND_MEDIA',
        commissionRateBps: 1000
      }
    });
    assert.equal(create.status, 201);
    assert.equal(create.data.accreditationStatus, 'PENDING');
    vendorId = create.data.id;

    // Duplicate business name rejected.
    const dup = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/vendors`, {
      method: 'POST',
      token: tenantA.accessToken,
      body: {
        businessName: 'Blessed Bookshop',
        contactName: 'Someone',
        contactPhone: '+2348090000009',
        category: 'BOOKS_AND_MEDIA'
      }
    });
    assert.equal(dup.status, 400);

    // Commission cannot be recorded before accreditation.
    const early = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/vendors/${vendorId}/commission`, {
      method: 'POST',
      token: tenantA.accessToken,
      body: { periodLabel: 'Day 1', grossAmountMinor: 100000 }
    });
    assert.equal(early.status, 400);

    // Allocating a stall to a venue not linked to the event is rejected.
    const badVenue = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/vendors/${vendorId}/accreditation`, {
      method: 'PATCH',
      token: tenantA.accessToken,
      body: { accreditationStatus: 'ACCREDITED', allocatedVenueId: '00000000-0000-0000-0000-000000000000' }
    });
    assert.equal(badVenue.status, 400);

    // Accredit + allocate stall to a linked venue.
    const accredit = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/vendors/${vendorId}/accreditation`, {
      method: 'PATCH',
      token: tenantA.accessToken,
      body: { accreditationStatus: 'ACCREDITED', stallLabel: 'Stall A12', allocatedVenueId: hallVenueId }
    });
    assert.equal(accredit.status, 200);

    // Commission maths: 10% of 100000 minor = 10000 minor.
    const comm = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/vendors/${vendorId}/commission`, {
      method: 'POST',
      token: tenantA.accessToken,
      body: { periodLabel: 'Day 1', grossAmountMinor: 100000, note: 'Saturday sales' }
    });
    assert.equal(comm.status, 201);
    assert.equal(comm.data.commissionAmountMinor, 10000);

    const list = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/vendors`, { token: tenantA.accessToken });
    assert.equal(list.status, 200);
    const v = list.data.find((row) => row.id === vendorId);
    assert.equal(v.accreditationStatus, 'ACCREDITED');
    assert.equal(v.stallLabel, 'Stall A12');
    assert.equal(v.grossTotalMinor, 100000);
    assert.equal(v.commissionTotalMinor, 10000);

    // Cross-tenant cannot see tenant A's vendors.
    const cross = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/vendors`, { token: tenantB.accessToken });
    assert.equal(cross.status, 404);
  });

  await t.test('Feature #17: volunteer self-service (token-authorised) + staff workflow', async () => {
    // A duty shift assigned to the medical deployment, plus an unassigned shift.
    const shiftStart = new Date(now.getTime() + 3 * 3_600_000).toISOString();
    const shiftEnd = new Date(now.getTime() + 6 * 3_600_000).toISOString();
    const assignedShift = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/shifts`, {
      method: 'POST',
      token: tenantA.accessToken,
      body: {
        departmentCode: 'MEDICAL',
        teamName: 'Field Medics',
        venueId: hallVenueId,
        shiftTitle: 'Morning Aid Post',
        shiftDate: startDate,
        startsAtIso: shiftStart,
        endsAtIso: shiftEnd,
        requiredHeadcount: 2,
        assignedDeploymentIds: [medicalDeploymentId]
      }
    });
    assert.equal(assignedShift.status, 201, `create shift => ${assignedShift.status} ${JSON.stringify(assignedShift.data)}`);
    const assignedShiftId = assignedShift.data.id;

    const otherShift = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/shifts`, {
      method: 'POST',
      token: tenantA.accessToken,
      body: {
        departmentCode: 'MEDICAL',
        teamName: 'Field Medics',
        venueId: hallVenueId,
        shiftTitle: 'Evening Aid Post',
        shiftDate: startDate,
        startsAtIso: new Date(now.getTime() + 7 * 3_600_000).toISOString(),
        endsAtIso: new Date(now.getTime() + 9 * 3_600_000).toISOString(),
        requiredHeadcount: 2
      }
    });
    assert.equal(otherShift.status, 201);
    const otherShiftId = otherShift.data.id;

    const token = medicVolunteerSelfToken;

    // Bogus token is rejected.
    const bogus = await jsonReq(baseUrl, '/api/v1/workforce/self/dashboard', {
      method: 'POST',
      body: { token: 'z'.repeat(24) }
    });
    assert.equal(bogus.status, 404);

    // Dashboard shows the volunteer, their deployment and the assigned shift.
    const dash = await jsonReq(baseUrl, '/api/v1/workforce/self/dashboard', {
      method: 'POST',
      body: { token }
    });
    assert.equal(dash.status, 201, `dashboard => ${dash.status} ${JSON.stringify(dash.data)}`);
    assert.equal(dash.data.totalRecognitionPoints, 0);
    assert.equal(dash.data.deployments.length, 1);
    assert.ok(dash.data.deployments[0].shifts.some((s) => s.shiftId === assignedShiftId));

    // Availability: bad window rejected, good window recorded.
    const badWindow = await jsonReq(baseUrl, '/api/v1/workforce/self/availability', {
      method: 'POST',
      body: {
        token,
        eventId: eventA.id,
        unavailableFromIso: new Date(now.getTime() + 2 * 3_600_000).toISOString(),
        unavailableToIso: new Date(now.getTime() + 1 * 3_600_000).toISOString()
      }
    });
    assert.equal(badWindow.status, 400);

    const goodWindow = await jsonReq(baseUrl, '/api/v1/workforce/self/availability', {
      method: 'POST',
      body: {
        token,
        eventId: eventA.id,
        unavailableFromIso: new Date(now.getTime() + 20 * 3_600_000).toISOString(),
        unavailableToIso: new Date(now.getTime() + 24 * 3_600_000).toISOString(),
        note: 'Family event'
      }
    });
    assert.equal(goodWindow.status, 201);
    assert.equal(goodWindow.data.recorded, true);

    // Availability for an event the volunteer is not deployed to is rejected.
    const notDeployed = await jsonReq(baseUrl, '/api/v1/workforce/self/availability', {
      method: 'POST',
      body: {
        token,
        eventId: '00000000-0000-0000-0000-000000000000',
        unavailableFromIso: new Date(now.getTime() + 20 * 3_600_000).toISOString(),
        unavailableToIso: new Date(now.getTime() + 24 * 3_600_000).toISOString()
      }
    });
    assert.equal(notDeployed.status, 400);

    // Shift swap: not assigned to the other shift.
    const notAssigned = await jsonReq(baseUrl, '/api/v1/workforce/self/shift-swap', {
      method: 'POST',
      body: { token, shiftId: otherShiftId, reason: 'conflict' }
    });
    assert.equal(notAssigned.status, 400);

    // Shift swap on the assigned shift succeeds; a duplicate open request is blocked.
    const swap = await jsonReq(baseUrl, '/api/v1/workforce/self/shift-swap', {
      method: 'POST',
      body: { token, shiftId: assignedShiftId, reason: 'Clinic appointment' }
    });
    assert.equal(swap.status, 201);
    assert.equal(swap.data.created, true);
    const swapRequestId = swap.data.requestId;

    const dupSwap = await jsonReq(baseUrl, '/api/v1/workforce/self/shift-swap', {
      method: 'POST',
      body: { token, shiftId: assignedShiftId }
    });
    assert.equal(dupSwap.status, 400);

    // Staff see the open swap and resolve it (second resolve is a no-op 404).
    const listSwaps = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/shift-swaps`, {
      token: tenantA.accessToken
    });
    assert.equal(listSwaps.status, 200);
    assert.ok(listSwaps.data.some((r) => r.id === swapRequestId && r.status === 'OPEN'));

    const resolve = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/shift-swaps/${swapRequestId}`, {
      method: 'PATCH',
      token: tenantA.accessToken,
      body: { resolution: 'APPROVED', resolutionNote: 'Covered by Dan' }
    });
    assert.equal(resolve.status, 200);
    const resolveAgain = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/shift-swaps/${swapRequestId}`, {
      method: 'PATCH',
      token: tenantA.accessToken,
      body: { resolution: 'DECLINED' }
    });
    assert.equal(resolveAgain.status, 404);

    // Recognition points awarded by staff show up on the self dashboard.
    const award = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/volunteers/${dash.data.volunteerId}/recognition`,
      { method: 'POST', token: tenantA.accessToken, body: { points: 25, reason: 'Great service' } }
    );
    assert.equal(award.status, 201);
    assert.equal(award.data.recognitionPoints, 25);

    const dash2 = await jsonReq(baseUrl, '/api/v1/workforce/self/dashboard', {
      method: 'POST',
      body: { token }
    });
    assert.equal(dash2.data.totalRecognitionPoints, 25);
  });
});
