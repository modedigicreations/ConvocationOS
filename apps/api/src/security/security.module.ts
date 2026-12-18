import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Global,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Module,
  OnModuleDestroy,
  OnModuleInit,
  SetMetadata,
  UnauthorizedException
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SignJWT, jwtVerify } from 'jose';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import {
  resolveEffectivePermissions,
  STEP_UP_MFA_PERMISSIONS,
  type DepartmentCode,
  type DepartmentMembershipClaim,
  type DepartmentRole,
  type OrgRole,
  type Permission
} from '@convocationos/contracts';
import {
  computeAuditChainHash,
  decryptDepartmentField,
  decryptRootSecret,
  encryptDepartmentField,
  encryptRootSecret,
  unwrapTenantDek,
  wrapTenantDek,
  generateTenantDek,
  type DepartmentFieldAad
} from '@convocationos/crypto';
import { ConvocationDb, type WorkspaceDbContext } from '@convocationos/db';

export const REQUIRED_PERMISSION_KEY = 'convocation_required_permission';
export const RequirePermission = (permission: Permission) =>
  SetMetadata(REQUIRED_PERMISSION_KEY, permission);

export interface AuthenticatedPrincipal {
  userId: string;
  tenantId: string;
  email: string;
  fullName: string;
  orgRole: OrgRole;
  memberships: DepartmentMembershipClaim[];
  departments: DepartmentCode[];
  permissions: Set<Permission>;
  totpEnabled: boolean;
}

export interface AuthenticatedRequest {
  headers: Record<string, string | string[] | undefined>;
  ip?: string;
  socket?: { remoteAddress?: string };
  principal?: AuthenticatedPrincipal;
  dbContext?: WorkspaceDbContext;
}

const DEV_DEFAULT_KEK = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const DEV_DEFAULT_JWT = 'convocationos-local-dev-jwt-secret-minimum-32-bytes-long!!';
const DEV_DEFAULT_AUDIT = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
const DEV_DEFAULT_DB_PW = 'change_me_strong_db_password';

@Injectable()
export class RuntimeConfigService {
  readonly port = Number(process.env.PORT ?? 4300);
  readonly host = process.env.HOST ?? '0.0.0.0';
  readonly webOrigin = process.env.WEB_ORIGIN ?? 'http://127.0.0.1:3300';
  readonly databaseAdminUrl =
    process.env.DATABASE_ADMIN_URL ?? 'postgresql://postgres@127.0.0.1:5432/convocationos';
  readonly databaseAppUrl =
    process.env.DATABASE_APP_URL ??
    `postgresql://convocation_app:${DEV_DEFAULT_DB_PW}@127.0.0.1:5432/convocationos`;
  readonly dbAppRolePassword = process.env.DB_APP_ROLE_PASSWORD ?? DEV_DEFAULT_DB_PW;
  readonly masterKekHex = process.env.CONVOCATION_MASTER_KEK_HEX ?? DEV_DEFAULT_KEK;
  readonly jwtSecret = process.env.CONVOCATION_JWT_SECRET ?? DEV_DEFAULT_JWT;
  readonly auditHmacHex = process.env.CONVOCATION_AUDIT_HMAC_HEX ?? DEV_DEFAULT_AUDIT;
  readonly autoMigrate = process.env.CONVOCATION_SKIP_AUTO_MIGRATE !== 'true';

  constructor() {
    if (this.jwtSecret.length < 32) {
      throw new Error('CONVOCATION_JWT_SECRET must be at least 32 characters long');
    }
    if (!/^[0-9a-fA-F]{64}$/.test(this.masterKekHex)) {
      throw new Error('CONVOCATION_MASTER_KEK_HEX must be 64 hex characters (32 bytes)');
    }
    if (!/^[0-9a-fA-F]{64}$/.test(this.auditHmacHex)) {
      throw new Error('CONVOCATION_AUDIT_HMAC_HEX must be 64 hex characters (32 bytes)');
    }
    if (process.env.NODE_ENV === 'production') {
      if (
        this.masterKekHex === DEV_DEFAULT_KEK ||
        this.jwtSecret === DEV_DEFAULT_JWT ||
        this.auditHmacHex === DEV_DEFAULT_AUDIT ||
        this.dbAppRolePassword === DEV_DEFAULT_DB_PW
      ) {
        throw new Error(
          'Production startup blocked: cryptographic keys and DB credentials must not use development defaults'
        );
      }
      // Fail loudly on a misconfigured database URL instead of silently
      // falling back to localhost (pg's default when the string is empty).
      for (const [name, value] of [
        ['DATABASE_ADMIN_URL', this.databaseAdminUrl],
        ['DATABASE_APP_URL', this.databaseAppUrl]
      ] as const) {
        const v = value.trim();
        if (v === '') {
          throw new Error(
            `Production startup blocked: ${name} is empty. Set it to your database connection string ` +
              '(e.g. a Railway reference such as ${{Postgres.DATABASE_URL}}). The app does not fall back ' +
              'to localhost in production.'
          );
        }
        if (v.includes('${{')) {
          throw new Error(
            `Production startup blocked: ${name} contains an unresolved variable reference (${v}). ` +
              'Check that the referenced service and variable name exist.'
          );
        }
        if (/@(\[::1\]|::1|127\.0\.0\.1|localhost)(:|\/|$)/i.test(v)) {
          throw new Error(
            `Production startup blocked: ${name} points at localhost, which is never correct in ` +
              'production. Point it at your managed database host.'
          );
        }
      }
    }
  }
}

@Injectable()
export class DatabaseService implements OnModuleInit, OnModuleDestroy {
  readonly db: ConvocationDb;

  constructor(@Inject(RuntimeConfigService) private readonly config: RuntimeConfigService) {
    this.db = new ConvocationDb({
      adminConnectionString: this.config.databaseAdminUrl,
      appConnectionString: this.config.databaseAppUrl
    });
  }

  async onModuleInit(): Promise<void> {
    if (!this.config.autoMigrate) {
      return;
    }
    // Retry transient connection failures at boot: on platforms like Railway,
    // private networking (and the database itself) can take a few seconds to
    // become reachable after the container starts.
    const maxAttempts = 10;
    const delayMs = 2000;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        await this.db.migrate(this.config.dbAppRolePassword);
        return;
      } catch (error: unknown) {
        const err = error as { code?: string; errors?: Array<{ code?: string }> } | null;
        const code = err?.code ?? err?.errors?.[0]?.code;
        const transient =
          code === 'ECONNREFUSED' ||
          code === 'ENOTFOUND' ||
          code === 'ETIMEDOUT' ||
          code === 'EAI_AGAIN';
        if (!transient || attempt === maxAttempts) {
          throw error;
        }
        process.stderr.write(
          `DB not reachable yet (attempt ${attempt}/${maxAttempts}, ${code}); retrying in ${delayMs}ms\n`
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.db.close();
  }
}

@Injectable()
export class CryptoService {
  private readonly jwtKey: Uint8Array;

  constructor(@Inject(RuntimeConfigService) private readonly config: RuntimeConfigService) {
    this.jwtKey = new TextEncoder().encode(this.config.jwtSecret);
  }

  createWrappedTenantDek(tenantId: string): { dek: Buffer; wrappedDek: string } {
    const dek = generateTenantDek();
    const wrappedDek = wrapTenantDek(dek, this.config.masterKekHex, tenantId);
    return { dek, wrappedDek };
  }

  unwrapDek(wrappedDek: string, tenantId: string): Buffer {
    return unwrapTenantDek(wrappedDek, this.config.masterKekHex, tenantId);
  }

  encryptField(plaintext: string, dek: Buffer, aad: DepartmentFieldAad): string {
    return encryptDepartmentField(plaintext, dek, aad);
  }

  decryptField(envelope: string, dek: Buffer, aad: DepartmentFieldAad): string {
    return decryptDepartmentField(envelope, dek, aad);
  }

  wrapRootSecret(plaintext: string, contextAad: string): string {
    return encryptRootSecret(plaintext, this.config.masterKekHex, contextAad);
  }

  unwrapRootSecret(envelope: string, contextAad: string): string {
    return decryptRootSecret(envelope, this.config.masterKekHex, contextAad);
  }

  async signAccessToken(payload: {
    userId: string;
    tenantId: string;
    orgRole: OrgRole;
  }): Promise<string> {
    return new SignJWT({
      tid: payload.tenantId,
      role: payload.orgRole,
      typ: 'ACCESS'
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(payload.userId)
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime('20m')
      .sign(this.jwtKey);
  }

  async verifyAccessToken(token: string): Promise<{ userId: string; tenantId: string }> {
    try {
      const { payload } = await jwtVerify(token, this.jwtKey, {
        algorithms: ['HS256']
      });
      if (
        payload.typ !== 'ACCESS' ||
        typeof payload.sub !== 'string' ||
        typeof payload.tid !== 'string'
      ) {
        throw new UnauthorizedException('Invalid access token claims');
      }
      return { userId: payload.sub, tenantId: payload.tid };
    } catch {
      throw new UnauthorizedException('Invalid or expired access token');
    }
  }

  async signStepUpToken(params: {
    userId: string;
    tenantId: string;
    purpose: Permission;
  }): Promise<{ stepUpToken: string; jti: string; expiresAtIso: string }> {
    const jti = randomUUID();
    const expSec = Math.floor(Date.now() / 1000) + 300;
    const stepUpToken = await new SignJWT({
      tid: params.tenantId,
      pur: params.purpose,
      typ: 'STEP_UP'
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(params.userId)
      .setJti(jti)
      .setIssuedAt()
      .setExpirationTime(expSec)
      .sign(this.jwtKey);
    return {
      stepUpToken,
      jti,
      expiresAtIso: new Date(expSec * 1000).toISOString()
    };
  }

  async verifyStepUpToken(token: string): Promise<{
    jti: string;
    userId: string;
    tenantId: string;
    purpose: string;
    expiresAt: Date;
  }> {
    try {
      const { payload } = await jwtVerify(token, this.jwtKey, {
        algorithms: ['HS256']
      });
      if (
        payload.typ !== 'STEP_UP' ||
        typeof payload.jti !== 'string' ||
        typeof payload.sub !== 'string' ||
        typeof payload.tid !== 'string' ||
        typeof payload.pur !== 'string' ||
        typeof payload.exp !== 'number'
      ) {
        throw new ForbiddenException('Invalid step-up MFA token claims');
      }
      return {
        jti: payload.jti,
        userId: payload.sub,
        tenantId: payload.tid,
        purpose: payload.pur,
        expiresAt: new Date(payload.exp * 1000)
      };
    } catch {
      throw new ForbiddenException('Step-up MFA token is invalid or expired');
    }
  }
}

@Injectable()
export class AuditLedgerService {
  constructor(@Inject(RuntimeConfigService) private readonly config: RuntimeConfigService) {}

  async append(
    client: pg.PoolClient,
    params: {
      tenantId: string;
      actorUserId: string | null;
      departmentCode?: string | null;
      action: string;
      targetType: string;
      targetId: string;
      metadata?: Record<string, unknown>;
    }
  ): Promise<void> {
    const headRes = await client.query<{ next_seq: string; prev_hash: string }>(
      'SELECT next_seq, prev_hash FROM acquire_audit_chain_head($1)',
      [params.tenantId]
    );
    const head = headRes.rows[0];
    if (!head) {
      throw new Error('Failed to acquire audit chain head');
    }
    const sequenceNo = Number(head.next_seq);
    const createdAtIso = new Date().toISOString();
    const sortedMeta = Object.keys(params.metadata ?? {})
      .sort()
      .reduce<Record<string, unknown>>((acc, k) => {
        acc[k] = params.metadata?.[k];
        return acc;
      }, {});
    const metadataCanonicalJson = JSON.stringify(sortedMeta);

    const entryHash = computeAuditChainHash(this.config.auditHmacHex, {
      tenantId: params.tenantId,
      sequenceNo,
      prevHash: head.prev_hash,
      actorUserId: params.actorUserId,
      departmentCode: params.departmentCode ?? null,
      action: params.action,
      targetType: params.targetType,
      targetId: params.targetId,
      metadataCanonicalJson,
      createdAtIso
    });

    // Blind INSERT without RETURNING so write-only PUBLIC_PORTAL sessions succeed cleanly
    await client.query(
      `INSERT INTO audit_events (
        tenant_id, sequence_no, prev_hash, entry_hash, actor_user_id,
        department_code, action, target_type, target_id, metadata_json,
        metadata_canonical, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12::timestamptz)`,
      [
        params.tenantId,
        sequenceNo,
        head.prev_hash,
        entryHash,
        params.actorUserId,
        params.departmentCode ?? null,
        params.action,
        params.targetType,
        params.targetId,
        metadataCanonicalJson,
        metadataCanonicalJson,
        createdAtIso
      ]
    );

    await client.query('SELECT commit_audit_chain_head($1, $2, $3)', [
      params.tenantId,
      sequenceNo,
      entryHash
    ]);
  }
}

@Injectable()
export class RateLimiterService {
  private readonly buckets = new Map<string, number[]>();
  private static readonly MAX_BUCKETS = 10_000;

  enforce(key: string, maxRequests: number, windowMs: number): void {
    const now = Date.now();
    const cutoff = now - windowMs;
    const recent = (this.buckets.get(key) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= maxRequests) {
      throw new HttpException(
        'Rate limit exceeded. Please wait before retrying.',
        HttpStatus.TOO_MANY_REQUESTS
      );
    }
    recent.push(now);
    this.buckets.delete(key);
    this.buckets.set(key, recent);

    if (this.buckets.size > RateLimiterService.MAX_BUCKETS) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey !== undefined) {
        this.buckets.delete(oldestKey);
      }
    }
  }
}

@Injectable()
export class ConvocationAuthGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(CryptoService) private readonly crypto: CryptoService,
    @Inject(DatabaseService) private readonly database: DatabaseService
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const rawAuth = req.headers['authorization'];
    const authHeader = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new UnauthorizedException('Missing Bearer authorization header');
    }

    const token = authHeader.slice('Bearer '.length).trim();
    const verified = await this.crypto.verifyAccessToken(token);

    const requiredPerm = this.reflector.getAllAndOverride<Permission | undefined>(
      REQUIRED_PERMISSION_KEY,
      [context.getHandler(), context.getClass()]
    );

    const rawStepUp = req.headers['x-step-up-token'];
    const stepUpHeader = Array.isArray(rawStepUp) ? rawStepUp[0] : rawStepUp;

    const principal = await this.database.db.withAuthSystemContext(
      verified.tenantId,
      async (client) => {
        const userRes = await client.query<{
          id: string;
          email: string;
          full_name: string;
          org_role: OrgRole;
          is_active: boolean;
          totp_enabled: boolean;
        }>(
          `SELECT id, email, full_name, org_role, is_active, totp_enabled
           FROM users
           WHERE id = $1 AND tenant_id = $2`,
          [verified.userId, verified.tenantId]
        );
        const user = userRes.rows[0];
        if (!user || !user.is_active) {
          throw new UnauthorizedException('User account is inactive or missing');
        }

        const memRes = await client.query<{
          department_code: DepartmentCode;
          department_role: DepartmentRole;
        }>(
          `SELECT department_code, department_role
           FROM user_department_memberships
           WHERE tenant_id = $1 AND user_id = $2`,
          [verified.tenantId, user.id]
        );

        const memberships: DepartmentMembershipClaim[] = memRes.rows.map((r) => ({
          departmentCode: r.department_code,
          departmentRole: r.department_role
        }));
        const departments = memberships.map((m) => m.departmentCode);
        const permissions = resolveEffectivePermissions(user.org_role, memberships);

        if (requiredPerm && !permissions.has(requiredPerm)) {
          throw new ForbiddenException(`Missing required permission: ${requiredPerm}`);
        }

        if (requiredPerm && STEP_UP_MFA_PERMISSIONS.has(requiredPerm)) {
          if (!stepUpHeader) {
            throw new ForbiddenException(
              `Step-Up MFA required for ${requiredPerm} (provide x-step-up-token)`
            );
          }
          const stepUp = await this.crypto.verifyStepUpToken(stepUpHeader);
          if (
            stepUp.tenantId !== verified.tenantId ||
            stepUp.userId !== user.id ||
            stepUp.purpose !== requiredPerm
          ) {
            throw new ForbiddenException('Step-up MFA token scope mismatch');
          }
          const consumeRes = await client.query<{ jti: string }>(
            `INSERT INTO consumed_step_up_tokens (jti, tenant_id, user_id, purpose, expires_at)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (jti) DO NOTHING
             RETURNING jti`,
            [stepUp.jti, verified.tenantId, user.id, requiredPerm, stepUp.expiresAt.toISOString()]
          );
          if (consumeRes.rowCount === 0) {
            throw new ForbiddenException('Step-up MFA token has already been consumed');
          }
        }

        return {
          userId: user.id,
          tenantId: verified.tenantId,
          email: user.email,
          fullName: user.full_name,
          orgRole: user.org_role,
          memberships,
          departments,
          permissions,
          totpEnabled: user.totp_enabled
        } satisfies AuthenticatedPrincipal;
      }
    );

    req.principal = principal;
    req.dbContext = {
      tenantId: principal.tenantId,
      userId: principal.userId,
      orgRole: principal.orgRole,
      departments: principal.departments
    };
    return true;
  }
}

@Global()
@Module({
  providers: [
    RuntimeConfigService,
    DatabaseService,
    CryptoService,
    AuditLedgerService,
    RateLimiterService,
    ConvocationAuthGuard
  ],
  exports: [
    RuntimeConfigService,
    DatabaseService,
    CryptoService,
    AuditLedgerService,
    RateLimiterService,
    ConvocationAuthGuard
  ]
})
export class SecurityModule {}
