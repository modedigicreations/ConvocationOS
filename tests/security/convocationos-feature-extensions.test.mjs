import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import pg from 'pg';
import { computeTotpCode } from '../../packages/crypto/dist/index.js';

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
  const setup = await jsonReq(baseUrl, '/api/v1/auth/mfa/setup', { method: 'POST', token, body: {} });
  assert.equal(setup.status, 201);
  const secret = setup.data.secretBase32;
  const code = computeTotpCode(secret, Math.floor(Date.now() / 30_000) - 1);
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
  assert.equal(res.status, 201, `step-up for ${purpose} => ${res.status}`);
  return res.data.stepUpToken;
}

function ymd(date) {
  return date.toISOString().slice(0, 10);
}

test('ConvocationOS Feature Extensions: Crowd Safety Board, Year-over-Year & WhatsApp Self-Service', async (t) => {
  const pgDataDir = mkdtempSync(join(tmpdir(), 'convocationos-feat-pg-'));
  const pgPort = await getFreePort();
  const apiPort = await getFreePort();
  const appRolePw = 'convocation_feature_test_pw_2026';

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
  await adminPool.query('CREATE DATABASE convocationos_feat_test;');
  await adminPool.end();

  process.env.PORT = String(apiPort);
  process.env.DATABASE_ADMIN_URL = `postgresql://postgres@127.0.0.1:${pgPort}/convocationos_feat_test`;
  process.env.DATABASE_APP_URL = `postgresql://convocation_app:${appRolePw}@127.0.0.1:${pgPort}/convocationos_feat_test`;
  process.env.DB_APP_ROLE_PASSWORD = appRolePw;
  process.env.CONVOCATION_MASTER_KEK_HEX =
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  process.env.CONVOCATION_AUDIT_HMAC_HEX =
    'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
  process.env.CONVOCATION_JWT_SECRET = 'convocationos-feature-ext-test-jwt-secret-32-bytes-plus!';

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
  const sessionStart = new Date(now.getTime() - 3_600_000).toISOString(); // active now
  const sessionEnd = new Date(now.getTime() + 7_200_000).toISOString();

  let tenantA;
  let tenantB;
  let ownerAMfa;
  let packedVenueId; // capacity 2
  let bigVenueId; // capacity 1000
  let eventA;
  let eventAKeyword;

  await t.test('setup: bootstrap tenants, venues, event, active sessions', async () => {
    const bootA = await jsonReq(baseUrl, '/api/v1/auth/bootstrap', {
      method: 'POST',
      body: {
        organisationName: 'Covenant Assembly Intl',
        organisationSlug: 'covenant-assembly',
        primaryColorHex: '#0f766e',
        ownerFullName: 'Pastor Ada',
        ownerEmail: 'owner@covenant.org',
        ownerPassword: 'CovenantStrongPassword#2026!'
      }
    });
    assert.equal(bootA.status, 201);
    tenantA = bootA.data;

    const bootB = await jsonReq(baseUrl, '/api/v1/auth/bootstrap', {
      method: 'POST',
      body: {
        organisationName: 'Other Fellowship',
        organisationSlug: 'other-fellowship',
        primaryColorHex: '#1d4ed8',
        ownerFullName: 'Rev Sam',
        ownerEmail: 'owner@other.org',
        ownerPassword: 'OtherStrongPassword#2026!'
      }
    });
    assert.equal(bootB.status, 201);
    tenantB = bootB.data;

    const v1 = await jsonReq(baseUrl, '/api/v1/org/venues', {
      method: 'POST',
      token: tenantA.accessToken,
      body: {
        name: 'Overflow Marquee',
        code: 'MARQUEE-1',
        category: 'AUDITORIUM',
        campusName: 'Main Camp',
        capacity: 2
      }
    });
    assert.equal(v1.status, 201);
    packedVenueId = v1.data.id;

    const v2 = await jsonReq(baseUrl, '/api/v1/org/venues', {
      method: 'POST',
      token: tenantA.accessToken,
      body: {
        name: 'Grand Auditorium',
        code: 'GRAND-1',
        category: 'AUDITORIUM',
        campusName: 'Main Camp',
        capacity: 1000
      }
    });
    assert.equal(v2.status, 201);
    bigVenueId = v2.data.id;

    const ev = await jsonReq(baseUrl, '/api/v1/events', {
      method: 'POST',
      token: tenantA.accessToken,
      body: {
        name: 'Annual Convocation 2026',
        slug: 'annual-convocation-2026',
        startDate,
        endDate,
        expectedAttendance: 5000,
        venueIds: [packedVenueId, bigVenueId]
      }
    });
    assert.equal(ev.status, 201);
    eventA = ev.data;
    eventAKeyword = ev.data.whatsappKeyword;
    assert.ok(eventAKeyword && eventAKeyword.length > 0, 'event returns a whatsapp keyword');
  });

  let packedSessionId;
  let bigSessionId;

  await t.test('Feature 1: live crowd-density & capacity safety board', async () => {
    const mkSession = async (title, venueId) => {
      const s = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/sessions`, {
        method: 'POST',
        token: tenantA.accessToken,
        body: {
          title,
          sessionDate: startDate,
          dayNumber: 1,
          period: 'EVENING',
          venueId,
          startsAtIso: sessionStart,
          endsAtIso: sessionEnd
        }
      });
      assert.equal(s.status, 201);
      return s.data.id;
    };
    packedSessionId = await mkSession('Marquee Overflow Service', packedVenueId);
    bigSessionId = await mkSession('Grand Plenary', bigVenueId);

    const registerAndCheckin = async (fullName, phone, sessionId, venueId) => {
      const reg = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/delegates`, {
        method: 'POST',
        token: tenantA.accessToken,
        body: {
          fullName,
          phone,
          gender: 'FEMALE',
          branchOrChurch: 'Central Parish',
          category: 'DELEGATE'
        }
      });
      assert.equal(reg.status, 201);
      const chk = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/attendance/checkin`, {
        method: 'POST',
        token: tenantA.accessToken,
        body: { qrToken: reg.data.qrToken, sessionId, venueId, gateLabel: 'MAIN-GATE' }
      });
      assert.equal(chk.status, 201, `checkin => ${chk.status}`);
      return reg.data;
    };

    // Pack the small marquee to capacity (2/2 => CRITICAL); one in the big hall.
    await registerAndCheckin('Grace A', '+2348030000001', packedSessionId, packedVenueId);
    await registerAndCheckin('Grace B', '+2348030000002', packedSessionId, packedVenueId);
    await registerAndCheckin('Grace C', '+2348030000003', bigSessionId, bigVenueId);

    const board = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/command-centre/occupancy`, {
      token: tenantA.accessToken
    });
    assert.equal(board.status, 200);
    assert.equal(board.data.venues.length, 2);
    // Most-at-risk first.
    assert.equal(board.data.venues[0].venueId, packedVenueId);
    assert.equal(board.data.venues[0].liveOccupancy, 2);
    assert.equal(board.data.venues[0].utilizationPercent, 100);
    assert.equal(board.data.venues[0].densityBand, 'CRITICAL');
    const big = board.data.venues.find((v) => v.venueId === bigVenueId);
    assert.equal(big.liveOccupancy, 1);
    assert.equal(big.densityBand, 'NORMAL');
    assert.equal(board.data.highestBand, 'CRITICAL');
    assert.equal(board.data.venuesInCriticalCount, 1);
    assert.equal(board.data.totalLiveOccupancy, 3);

    // Cross-tenant: tenant B cannot read tenant A's board.
    const crossTenant = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA.id}/command-centre/occupancy`,
      { token: tenantB.accessToken }
    );
    assert.equal(crossTenant.status, 404);
  });

  await t.test('Feature 6: year-over-year analytics across clone lineage', async () => {
    ownerAMfa = await enrollAndEnableTotp(baseUrl, tenantA.accessToken);
    const stepUp = await mintStepUp(baseUrl, tenantA.accessToken, ownerAMfa, 'event:duplicate');

    const nextYearStart = ymd(new Date(now.getTime() + 365 * 86_400_000));
    const nextYearEnd = ymd(new Date(now.getTime() + 369 * 86_400_000));
    const dup = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/duplicate`, {
      method: 'POST',
      token: tenantA.accessToken,
      stepUpToken: stepUp,
      body: {
        newName: 'Annual Convocation 2027',
        newSlug: 'annual-convocation-2027',
        newStartDate: nextYearStart,
        newEndDate: nextYearEnd
      }
    });
    assert.equal(dup.status, 201, `duplicate => ${dup.status}`);
    const eventA2 = dup.data;
    assert.ok(eventA2.whatsappKeyword && eventA2.whatsappKeyword !== eventAKeyword);

    const yoy = await jsonReq(
      baseUrl,
      `/api/v1/events/${eventA2.id}/executive-report/year-over-year`,
      { token: tenantA.accessToken }
    );
    assert.equal(yoy.status, 200);
    assert.equal(yoy.data.editionsInLineage, 2);
    assert.equal(yoy.data.timeline.length, 2);
    // Ordered by start date ascending: original edition first.
    assert.equal(yoy.data.timeline[0].eventId, eventA.id);
    assert.equal(yoy.data.timeline[1].eventId, eventA2.id);
    assert.equal(yoy.data.timeline[1].isClone, true);
    // Original edition had 3 check-ins / 3 unique attendees from Feature 1.
    assert.equal(yoy.data.timeline[0].metrics.uniqueCheckedInAttendees, 3);
    assert.ok(yoy.data.comparisonToPreviousEdition);
    assert.equal(yoy.data.comparisonToPreviousEdition.previousEditionId, eventA.id);
  });

  await t.test('Feature 2: WhatsApp two-way self-service + per-tenant isolation', async () => {
    const delegatePhone = '+2348071112222';
    const reg = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/delegates`, {
      method: 'POST',
      token: tenantA.accessToken,
      body: {
        fullName: 'Tunde Balogun',
        phone: delegatePhone,
        gender: 'MALE',
        branchOrChurch: 'Harvest Parish',
        category: 'DELEGATE'
      }
    });
    assert.equal(reg.status, 201);

    // HELP menu (keyword only).
    const help = await jsonReq(baseUrl, '/api/v1/whatsapp/inbound', {
      method: 'POST',
      body: { fromPhone: delegatePhone, text: eventAKeyword }
    });
    assert.equal(help.status, 201);
    assert.equal(help.data.intent, 'HELP');
    assert.match(help.data.reply, new RegExp(eventAKeyword));

    // ROOM for a matched delegate without allocation.
    const room = await jsonReq(baseUrl, '/api/v1/whatsapp/inbound', {
      method: 'POST',
      body: { fromPhone: delegatePhone, text: `${eventAKeyword} ROOM` }
    });
    assert.equal(room.status, 201);
    assert.equal(room.data.matched, true);
    assert.equal(room.data.intent, 'ROOM');
    assert.match(room.data.reply, /accommodation/i);

    // Local-format phone normalises to the same delegate.
    const roomLocal = await jsonReq(baseUrl, '/api/v1/whatsapp/inbound', {
      method: 'POST',
      body: { fromPhone: '08071112222', text: `${eventAKeyword} ROOM` }
    });
    assert.equal(roomLocal.data.matched, true);

    // LOST with description is logged.
    const lost = await jsonReq(baseUrl, '/api/v1/whatsapp/inbound', {
      method: 'POST',
      body: { fromPhone: delegatePhone, text: `${eventAKeyword} LOST black leather bag` }
    });
    assert.equal(lost.data.matched, true);
    assert.equal(lost.data.intent, 'LOST');
    assert.match(lost.data.reply, /logged/i);

    // Unknown keyword => no tenant leak, not matched.
    const unknown = await jsonReq(baseUrl, '/api/v1/whatsapp/inbound', {
      method: 'POST',
      body: { fromPhone: delegatePhone, text: 'TOTALLYBOGUS ROOM' }
    });
    assert.equal(unknown.data.matched, false);
    assert.match(unknown.data.reply, /could not recognise/i);

    // Per-tenant isolation: tenant B has its own event + keyword; the tenant-A
    // delegate's phone must NOT match under tenant B (blind index is DEK-scoped).
    const vB = await jsonReq(baseUrl, '/api/v1/org/venues', {
      method: 'POST',
      token: tenantB.accessToken,
      body: { name: 'B Hall', code: 'BHALL', category: 'AUDITORIUM', campusName: 'B Camp', capacity: 100 }
    });
    assert.equal(vB.status, 201);
    const evB = await jsonReq(baseUrl, '/api/v1/events', {
      method: 'POST',
      token: tenantB.accessToken,
      body: {
        name: 'B Convocation',
        slug: 'b-convocation-2026',
        startDate,
        endDate,
        expectedAttendance: 100,
        venueIds: [vB.data.id]
      }
    });
    assert.equal(evB.status, 201);
    const keywordB = evB.data.whatsappKeyword;

    const crossMatch = await jsonReq(baseUrl, '/api/v1/whatsapp/inbound', {
      method: 'POST',
      body: { fromPhone: delegatePhone, text: `${keywordB} ROOM` }
    });
    assert.equal(crossMatch.data.matched, false, 'tenant-A phone must not match under tenant B');

    // Command Centre inbound log is tenant-scoped and auth-guarded.
    const logA = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/whatsapp/inbound-log`, {
      token: tenantA.accessToken
    });
    assert.equal(logA.status, 200);
    assert.ok(logA.data.length >= 4);
    assert.ok(logA.data.some((r) => r.intent === 'LOST'));

    const logNoAuth = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/whatsapp/inbound-log`);
    assert.equal(logNoAuth.status, 401);

    const logCross = await jsonReq(baseUrl, `/api/v1/events/${eventA.id}/whatsapp/inbound-log`, {
      token: tenantB.accessToken
    });
    assert.equal(logCross.status, 400);
  });
});
