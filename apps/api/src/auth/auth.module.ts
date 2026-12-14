import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Inject,
  Module,
  Post,
  Req,
  UnauthorizedException,
  UseGuards
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  BootstrapOrganisationSchema,
  CreateStaffUserSchema,
  DEPARTMENT_CODES,
  DEPARTMENT_LABELS,
  LoginSchema,
  MintStepUpTokenSchema,
  RefreshTokenSchema,
  SetupTotpRequestSchema,
  VerifyTotpSetupSchema,
  type DepartmentCode,
  type DepartmentRole,
  type OrgRole
} from '@convocationos/contracts';
import {
  buildOtpAuthUri,
  DUMMY_PASSWORD_HASH,
  generateOpaqueToken,
  generateTotpSecretBase32,
  hashPassword,
  sha256Hex,
  verifyPassword,
  verifyTotpCodeWithStep
} from '@convocationos/crypto';
import {
  AuditLedgerService,
  ConvocationAuthGuard,
  CryptoService,
  DatabaseService,
  RateLimiterService,
  RequirePermission,
  type AuthenticatedRequest
} from '../security/security.module.js';

function parseOrBadRequest<T>(schema: { safeParse: (v: unknown) => { success: boolean; data?: T; error?: { issues: unknown[] } } }, body: unknown): T {
  const res = schema.safeParse(body);
  if (!res.success || res.data === undefined) {
    throw new BadRequestException({
      message: 'Validation failed',
      issues: res.error?.issues ?? []
    });
  }
  return res.data;
}

@Controller('api/v1/auth')
export class AuthController {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(CryptoService) private readonly crypto: CryptoService,
    @Inject(AuditLedgerService) private readonly audit: AuditLedgerService,
    @Inject(RateLimiterService) private readonly rateLimiter: RateLimiterService
  ) {}

  @Post('bootstrap')
  async bootstrap(@Body() rawBody: unknown, @Req() req: AuthenticatedRequest) {
    const ip = req.ip ?? req.socket?.remoteAddress ?? 'local';
    this.rateLimiter.enforce(`bootstrap:${ip}`, 15, 60_000);
    const input = parseOrBadRequest(BootstrapOrganisationSchema, rawBody);

    const existing = await this.database.db.withPreAuthQuery(async (client) => {
      const r = await client.query<{ id: string }>('SELECT id FROM lookup_org_for_auth($1)', [
        input.organisationSlug
      ]);
      return r.rows[0];
    });
    if (existing) {
      throw new ConflictException('Organisation slug is already registered');
    }

    const tenantId = randomUUID();
    const userId = randomUUID();
    const { wrappedDek } = this.crypto.createWrappedTenantDek(tenantId);
    const passwordHash = hashPassword(input.ownerPassword);
    const refreshRaw = generateOpaqueToken(32);
    const refreshHash = sha256Hex(refreshRaw);
    const familyId = randomUUID();

    await this.database.db.withAuthSystemContext(tenantId, async (client) => {
      await client.query(
        `INSERT INTO organisations (id, name, slug, wrapped_dek, primary_color_hex)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          tenantId,
          input.organisationName,
          input.organisationSlug,
          wrappedDek,
          input.primaryColorHex
        ]
      );

      for (const code of DEPARTMENT_CODES) {
        await client.query(
          `INSERT INTO standing_departments (tenant_id, department_code, display_name)
           VALUES ($1, $2, $3)`,
          [tenantId, code, DEPARTMENT_LABELS[code]]
        );
      }

      await client.query(
        `INSERT INTO users (id, tenant_id, email, full_name, password_hash, org_role)
         VALUES ($1, $2, $3, $4, $5, 'ORG_OWNER')`,
        [userId, tenantId, input.ownerEmail.toLowerCase(), input.ownerFullName, passwordHash]
      );

      await client.query(
        `INSERT INTO refresh_tokens (tenant_id, user_id, family_id, token_hash, expires_at)
         VALUES ($1, $2, $3, $4, now() + interval '14 days')`,
        [tenantId, userId, familyId, refreshHash]
      );

      await this.audit.append(client, {
        tenantId,
        actorUserId: userId,
        action: 'ORGANISATION_BOOTSTRAPPED',
        targetType: 'organisation',
        targetId: tenantId,
        metadata: { slug: input.organisationSlug }
      });
    });

    const accessToken = await this.crypto.signAccessToken({
      userId,
      tenantId,
      orgRole: 'ORG_OWNER'
    });

    return {
      organisation: {
        id: tenantId,
        name: input.organisationName,
        slug: input.organisationSlug,
        primaryColorHex: input.primaryColorHex
      },
      user: {
        id: userId,
        fullName: input.ownerFullName,
        email: input.ownerEmail.toLowerCase(),
        orgRole: 'ORG_OWNER' as OrgRole,
        departmentMemberships: []
      },
      accessToken,
      refreshToken: refreshRaw
    };
  }

  @Post('login')
  async login(@Body() rawBody: unknown, @Req() req: AuthenticatedRequest) {
    const input = parseOrBadRequest(LoginSchema, rawBody);
    const ip = req.ip ?? req.socket?.remoteAddress ?? 'local';
    this.rateLimiter.enforce(`login:${ip}:${input.organisationSlug}`, 20, 60_000);

    const org = await this.database.db.withPreAuthQuery(async (client) => {
      const r = await client.query<{
        id: string;
        name: string;
        slug: string;
        primary_color_hex: string;
      }>('SELECT id, name, slug, primary_color_hex FROM lookup_org_for_auth($1)', [
        input.organisationSlug
      ]);
      return r.rows[0];
    });

    if (!org) {
      verifyPassword(input.password, DUMMY_PASSWORD_HASH);
      throw new UnauthorizedException('Invalid credentials');
    }

    return this.database.db.withAuthSystemContext(org.id, async (client) => {
      const userRes = await client.query<{
        id: string;
        email: string;
        full_name: string;
        password_hash: string;
        org_role: OrgRole;
        is_active: boolean;
        totp_enabled: boolean;
        totp_secret_ciphertext: string | null;
        last_totp_step: string | null;
      }>(
        `SELECT id, email, full_name, password_hash, org_role, is_active,
                totp_enabled, totp_secret_ciphertext, last_totp_step
         FROM users
         WHERE tenant_id = $1 AND email = $2
         FOR UPDATE`,
        [org.id, input.email.toLowerCase()]
      );

      const user = userRes.rows[0];
      if (!user || !user.is_active) {
        verifyPassword(input.password, DUMMY_PASSWORD_HASH);
        throw new UnauthorizedException('Invalid credentials');
      }

      const validPw = verifyPassword(input.password, user.password_hash);
      if (!validPw) {
        throw new UnauthorizedException('Invalid credentials');
      }

      if (user.totp_enabled) {
        if (!input.totpCode || !user.totp_secret_ciphertext) {
          throw new UnauthorizedException('TOTP MFA code required');
        }
        const secretBase32 = this.crypto.unwrapRootSecret(
          user.totp_secret_ciphertext,
          `totp:${user.id}`
        );
        const lastStep = user.last_totp_step !== null ? Number(user.last_totp_step) : null;
        const mfaCheck = verifyTotpCodeWithStep(secretBase32, input.totpCode, lastStep);
        if (!mfaCheck.valid) {
          throw new UnauthorizedException('Invalid or replayed TOTP MFA code');
        }
        await client.query('UPDATE users SET last_totp_step = $1 WHERE id = $2', [
          mfaCheck.matchedStep,
          user.id
        ]);
      }

      const memRes = await client.query<{
        department_code: DepartmentCode;
        department_role: DepartmentRole;
      }>(
        `SELECT department_code, department_role
         FROM user_department_memberships
         WHERE tenant_id = $1 AND user_id = $2`,
        [org.id, user.id]
      );

      const refreshRaw = generateOpaqueToken(32);
      const refreshHash = sha256Hex(refreshRaw);
      const familyId = randomUUID();
      await client.query(
        `INSERT INTO refresh_tokens (tenant_id, user_id, family_id, token_hash, expires_at)
         VALUES ($1, $2, $3, $4, now() + interval '14 days')`,
        [org.id, user.id, familyId, refreshHash]
      );

      await this.audit.append(client, {
        tenantId: org.id,
        actorUserId: user.id,
        action: 'USER_LOGIN_SUCCEEDED',
        targetType: 'user',
        targetId: user.id,
        metadata: { mfaVerified: user.totp_enabled }
      });

      const accessToken = await this.crypto.signAccessToken({
        userId: user.id,
        tenantId: org.id,
        orgRole: user.org_role
      });

      return {
        organisation: {
          id: org.id,
          name: org.name,
          slug: org.slug,
          primaryColorHex: org.primary_color_hex
        },
        user: {
          id: user.id,
          fullName: user.full_name,
          email: user.email,
          orgRole: user.org_role,
          totpEnabled: user.totp_enabled,
          departmentMemberships: memRes.rows.map((r) => ({
            departmentCode: r.department_code,
            departmentRole: r.department_role
          }))
        },
        accessToken,
        refreshToken: refreshRaw
      };
    });
  }

  @Post('refresh')
  async refresh(@Body() rawBody: unknown, @Body('organisationSlug') orgSlugRaw?: string) {
    const input = parseOrBadRequest(RefreshTokenSchema, rawBody);
    const slug = typeof orgSlugRaw === 'string' ? orgSlugRaw.trim().toLowerCase() : '';
    if (!slug) {
      throw new BadRequestException('organisationSlug is required for refresh');
    }
    const org = await this.database.db.withPreAuthQuery(async (client) => {
      const r = await client.query<{ id: string }>('SELECT id FROM lookup_org_for_auth($1)', [slug]);
      return r.rows[0];
    });
    if (!org) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    const tokenHash = sha256Hex(input.refreshToken);
    const outcome = await this.database.db.withAuthSystemContext(org.id, async (client) => {
      const tokenRes = await client.query<{
        id: string;
        user_id: string;
        family_id: string;
        revoked_at: string | null;
        expires_at: string;
      }>(
        `SELECT id, user_id, family_id, revoked_at, expires_at
         FROM refresh_tokens
         WHERE tenant_id = $1 AND token_hash = $2
         FOR UPDATE`,
        [org.id, tokenHash]
      );
      const tokenRow = tokenRes.rows[0];
      if (!tokenRow) {
        throw new UnauthorizedException('Invalid refresh token');
      }

      if (tokenRow.revoked_at !== null) {
        // Reuse detected! Revoke entire refresh token family and commit before throwing 401.
        await client.query(
          `UPDATE refresh_tokens SET revoked_at = now()
           WHERE tenant_id = $1 AND family_id = $2 AND revoked_at IS NULL`,
          [org.id, tokenRow.family_id]
        );
        await this.audit.append(client, {
          tenantId: org.id,
          actorUserId: tokenRow.user_id,
          action: 'REFRESH_TOKEN_REUSE_FAMILY_REVOKED',
          targetType: 'refresh_token_family',
          targetId: tokenRow.family_id
        });
        return { reuseDetected: true as const };
      }

      if (new Date(tokenRow.expires_at).getTime() <= Date.now()) {
        throw new UnauthorizedException('Refresh token expired');
      }

      const userRes = await client.query<{ id: string; org_role: OrgRole; is_active: boolean }>(
        'SELECT id, org_role, is_active FROM users WHERE id = $1 AND tenant_id = $2',
        [tokenRow.user_id, org.id]
      );
      const user = userRes.rows[0];
      if (!user || !user.is_active) {
        throw new UnauthorizedException('User inactive');
      }

      const nextRaw = generateOpaqueToken(32);
      const nextHash = sha256Hex(nextRaw);
      const nextId = randomUUID();
      await client.query(
        `INSERT INTO refresh_tokens (id, tenant_id, user_id, family_id, token_hash, expires_at)
         VALUES ($1, $2, $3, $4, $5, now() + interval '14 days')`,
        [nextId, org.id, user.id, tokenRow.family_id, nextHash]
      );
      await client.query(
        `UPDATE refresh_tokens SET revoked_at = now(), replaced_by_id = $1 WHERE id = $2`,
        [nextId, tokenRow.id]
      );

      const accessToken = await this.crypto.signAccessToken({
        userId: user.id,
        tenantId: org.id,
        orgRole: user.org_role
      });
      return { reuseDetected: false as const, accessToken, refreshToken: nextRaw };
    });

    if (outcome.reuseDetected) {
      throw new UnauthorizedException('Refresh token reuse detected; session family revoked');
    }
    return { accessToken: outcome.accessToken, refreshToken: outcome.refreshToken };
  }

  @UseGuards(ConvocationAuthGuard)
  @Get('me')
  async me(@Req() req: AuthenticatedRequest) {
    const p = req.principal!;
    return {
      userId: p.userId,
      tenantId: p.tenantId,
      email: p.email,
      fullName: p.fullName,
      orgRole: p.orgRole,
      totpEnabled: p.totpEnabled,
      memberships: p.memberships,
      permissions: Array.from(p.permissions)
    };
  }

  @UseGuards(ConvocationAuthGuard)
  @Post('mfa/setup')
  async setupTotp(@Body() rawBody: unknown, @Req() req: AuthenticatedRequest) {
    const p = req.principal!;
    const input = parseOrBadRequest(SetupTotpRequestSchema, rawBody ?? {});
    const secretBase32 = generateTotpSecretBase32();
    const cipher = this.crypto.wrapRootSecret(secretBase32, `totp:${p.userId}`);

    await this.database.db.withAuthSystemContext(p.tenantId, async (client) => {
      const existingRes = await client.query<{
        totp_enabled: boolean;
        totp_secret_ciphertext: string | null;
        last_totp_step: string | null;
      }>(
        `SELECT totp_enabled, totp_secret_ciphertext, last_totp_step
         FROM users WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
        [p.userId, p.tenantId]
      );
      const existing = existingRes.rows[0];
      let nextLastStep: number | null =
        existing?.last_totp_step !== null && existing?.last_totp_step !== undefined
          ? Number(existing.last_totp_step)
          : null;

      if (existing?.totp_enabled) {
        if (!input.currentTotpCode || !existing.totp_secret_ciphertext) {
          throw new ForbiddenException(
            'TOTP MFA is already enabled; provide currentTotpCode to rotate authenticator secret'
          );
        }
        const currentSecret = this.crypto.unwrapRootSecret(
          existing.totp_secret_ciphertext,
          `totp:${p.userId}`
        );
        const check = verifyTotpCodeWithStep(currentSecret, input.currentTotpCode, nextLastStep);
        if (!check.valid) {
          throw new UnauthorizedException('Invalid or already-used currentTotpCode');
        }
        nextLastStep = check.matchedStep;
      }

      await client.query(
        `UPDATE users
         SET totp_secret_ciphertext = $1, totp_enabled = false, last_totp_step = $2
         WHERE id = $3 AND tenant_id = $4`,
        [cipher, nextLastStep, p.userId, p.tenantId]
      );

      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        action: 'TOTP_MFA_SETUP_INITIATED',
        targetType: 'user',
        targetId: p.userId,
        metadata: { rotatedFromActiveMfa: Boolean(existing?.totp_enabled) }
      });
    });

    return {
      secretBase32,
      otpAuthUri: buildOtpAuthUri({
        issuer: 'ConvocationOS',
        accountEmail: p.email,
        secretBase32
      })
    };
  }

  @UseGuards(ConvocationAuthGuard)
  @Post('mfa/enable')
  async enableTotp(@Body() rawBody: unknown, @Req() req: AuthenticatedRequest) {
    const p = req.principal!;
    const input = parseOrBadRequest(VerifyTotpSetupSchema, rawBody);

    return this.database.db.withAuthSystemContext(p.tenantId, async (client) => {
      const res = await client.query<{
        totp_secret_ciphertext: string | null;
        last_totp_step: string | null;
      }>(
        `SELECT totp_secret_ciphertext, last_totp_step
         FROM users WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
        [p.userId, p.tenantId]
      );
      const row = res.rows[0];
      if (!row?.totp_secret_ciphertext) {
        throw new BadRequestException('Run /mfa/setup first');
      }
      const secretBase32 = this.crypto.unwrapRootSecret(
        row.totp_secret_ciphertext,
        `totp:${p.userId}`
      );
      const lastStep = row.last_totp_step !== null ? Number(row.last_totp_step) : null;
      const check = verifyTotpCodeWithStep(secretBase32, input.totpCode, lastStep);
      if (!check.valid) {
        throw new UnauthorizedException('Invalid or already-used TOTP code');
      }

      await client.query(
        `UPDATE users SET totp_enabled = true, last_totp_step = $1 WHERE id = $2`,
        [check.matchedStep, p.userId]
      );
      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        action: 'TOTP_MFA_ENABLED',
        targetType: 'user',
        targetId: p.userId
      });
      return { totpEnabled: true };
    });
  }

  @UseGuards(ConvocationAuthGuard)
  @Post('mfa/step-up')
  async mintStepUp(@Body() rawBody: unknown, @Req() req: AuthenticatedRequest) {
    const p = req.principal!;
    const input = parseOrBadRequest(MintStepUpTokenSchema, rawBody);

    return this.database.db.withAuthSystemContext(p.tenantId, async (client) => {
      const res = await client.query<{
        totp_enabled: boolean;
        totp_secret_ciphertext: string | null;
        last_totp_step: string | null;
      }>(
        `SELECT totp_enabled, totp_secret_ciphertext, last_totp_step
         FROM users WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
        [p.userId, p.tenantId]
      );
      const row = res.rows[0];
      if (!row?.totp_enabled || !row.totp_secret_ciphertext) {
        throw new BadRequestException('Enable TOTP MFA before minting Step-Up tokens');
      }
      const secretBase32 = this.crypto.unwrapRootSecret(
        row.totp_secret_ciphertext,
        `totp:${p.userId}`
      );
      const lastStep = row.last_totp_step !== null ? Number(row.last_totp_step) : null;
      const check = verifyTotpCodeWithStep(secretBase32, input.totpCode, lastStep);
      if (!check.valid) {
        throw new UnauthorizedException('Invalid or already-consumed TOTP code');
      }

      await client.query('UPDATE users SET last_totp_step = $1 WHERE id = $2', [
        check.matchedStep,
        p.userId
      ]);

      const minted = await this.crypto.signStepUpToken({
        userId: p.userId,
        tenantId: p.tenantId,
        purpose: input.purpose
      });

      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        action: 'STEP_UP_MFA_MINTED',
        targetType: 'step_up_token',
        targetId: minted.jti,
        metadata: { purpose: input.purpose }
      });

      return minted;
    });
  }

  @UseGuards(ConvocationAuthGuard)
  @RequirePermission('org:manage')
  @Post('staff')
  async createStaff(@Body() rawBody: unknown, @Req() req: AuthenticatedRequest) {
    const p = req.principal!;
    const input = parseOrBadRequest(CreateStaffUserSchema, rawBody);
    if (input.orgRole === 'ORG_OWNER' && p.orgRole !== 'ORG_OWNER') {
      throw new ForbiddenException('Only an ORG_OWNER can provision another ORG_OWNER account');
    }
    const passwordHash = hashPassword(input.password);
    const newUserId = randomUUID();

    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const dup = await client.query('SELECT 1 FROM users WHERE tenant_id = $1 AND email = $2', [
        p.tenantId,
        input.email.toLowerCase()
      ]);
      if ((dup.rowCount ?? 0) > 0) {
        throw new ConflictException('Staff email already exists in this organisation');
      }

      await client.query(
        `INSERT INTO users (id, tenant_id, email, full_name, password_hash, org_role)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          newUserId,
          p.tenantId,
          input.email.toLowerCase(),
          input.fullName,
          passwordHash,
          input.orgRole
        ]
      );

      for (const m of input.departmentMemberships) {
        await client.query(
          `INSERT INTO user_department_memberships (tenant_id, user_id, department_code, department_role)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (tenant_id, user_id, department_code) DO UPDATE
           SET department_role = EXCLUDED.department_role`,
          [p.tenantId, newUserId, m.departmentCode, m.departmentRole]
        );
      }

      await this.audit.append(client, {
        tenantId: p.tenantId,
        actorUserId: p.userId,
        action: 'STAFF_USER_CREATED',
        targetType: 'user',
        targetId: newUserId,
        metadata: {
          orgRole: input.orgRole,
          departments: input.departmentMemberships.map((m) => m.departmentCode)
        }
      });

      return {
        id: newUserId,
        fullName: input.fullName,
        email: input.email.toLowerCase(),
        orgRole: input.orgRole,
        departmentMemberships: input.departmentMemberships
      };
    });
  }

  @UseGuards(ConvocationAuthGuard)
  @RequirePermission('org:manage')
  @Get('staff')
  async listStaff(@Req() req: AuthenticatedRequest) {
    const p = req.principal!;
    return this.database.db.withWorkspaceContext(req.dbContext!, async (client) => {
      const usersRes = await client.query<{
        id: string;
        email: string;
        full_name: string;
        org_role: OrgRole;
        is_active: boolean;
        totp_enabled: boolean;
        created_at: string;
      }>(
        `SELECT id, email, full_name, org_role, is_active, totp_enabled, created_at
         FROM users WHERE tenant_id = $1 ORDER BY created_at ASC`,
        [p.tenantId]
      );
      const memRes = await client.query<{
        user_id: string;
        department_code: DepartmentCode;
        department_role: DepartmentRole;
      }>(
        `SELECT user_id, department_code, department_role
         FROM user_department_memberships WHERE tenant_id = $1`,
        [p.tenantId]
      );

      return usersRes.rows.map((u) => ({
        id: u.id,
        email: u.email,
        fullName: u.full_name,
        orgRole: u.org_role,
        isActive: u.is_active,
        totpEnabled: u.totp_enabled,
        createdAt: u.created_at,
        departmentMemberships: memRes.rows
          .filter((m) => m.user_id === u.id)
          .map((m) => ({
            departmentCode: m.department_code,
            departmentRole: m.department_role
          }))
      }));
    });
  }
}

@Module({
  controllers: [AuthController]
})
export class AuthModule {}
