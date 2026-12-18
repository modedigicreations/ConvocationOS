import pg from 'pg';
import type { DepartmentCode, OrgRole } from '@convocationos/contracts';
import { runMigrations } from './migrations.js';

export { runMigrations };

const { Pool } = pg;

export interface WorkspaceDbContext {
  tenantId: string;
  userId: string;
  orgRole: OrgRole;
  departments: readonly DepartmentCode[];
}

export interface PublicPortalDbContext {
  tenantId: string;
  eventId: string;
}

/**
 * Resolve the pg `ssl` option from the DATABASE_SSL environment variable.
 *
 * Managed Postgres (Railway's public proxy, Render, Heroku, Supabase, …) require
 * TLS but present self-signed or intermediate certificates that Node will not
 * verify out of the box. Set `DATABASE_SSL=require` (or `true`/`1`) to enable TLS
 * without chain verification. Leave it unset for local/private-network Postgres.
 * Use `DATABASE_SSL=verify` to enable TLS with full certificate verification.
 */
function resolveSslOption(): pg.PoolConfig['ssl'] {
  const mode = (process.env.DATABASE_SSL ?? '').trim().toLowerCase();
  if (mode === '' || mode === 'false' || mode === '0' || mode === 'disable') {
    return undefined;
  }
  if (mode === 'verify' || mode === 'verify-full') {
    return { rejectUnauthorized: true };
  }
  // require | true | 1 | no-verify → TLS without chain verification
  return { rejectUnauthorized: false };
}

export class ConvocationDb {
  private readonly adminPool: pg.Pool;
  private readonly appPool: pg.Pool;

  constructor(params: { adminConnectionString: string; appConnectionString: string }) {
    const ssl = resolveSslOption();
    this.adminPool = new Pool({
      connectionString: params.adminConnectionString,
      max: 5,
      ssl
    });
    this.appPool = new Pool({
      connectionString: params.appConnectionString,
      max: 20,
      ssl
    });
  }

  async migrate(appRolePassword: string): Promise<void> {
    const client = await this.adminPool.connect();
    try {
      await runMigrations(client, appRolePassword);
    } finally {
      client.release();
    }
  }

  async withAuthSystemContext<T>(
    tenantId: string,
    fn: (client: pg.PoolClient) => Promise<T>
  ): Promise<T> {
    const client = await this.appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.mode', 'AUTH_SYSTEM', true)");
      await client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
      await client.query("SELECT set_config('app.user_id', '', true)");
      await client.query("SELECT set_config('app.org_role', '', true)");
      await client.query("SELECT set_config('app.departments', '', true)");
      await client.query("SELECT set_config('app.portal_event_id', '', true)");
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async withPreAuthQuery<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.mode', 'NONE', true)");
      await client.query("SELECT set_config('app.tenant_id', '', true)");
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async withWorkspaceContext<T>(
    ctx: WorkspaceDbContext,
    fn: (client: pg.PoolClient) => Promise<T>
  ): Promise<T> {
    const client = await this.appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.mode', 'WORKSPACE', true)");
      await client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', ctx.tenantId]);
      await client.query('SELECT set_config($1, $2, true)', ['app.user_id', ctx.userId]);
      await client.query('SELECT set_config($1, $2, true)', ['app.org_role', ctx.orgRole]);
      await client.query('SELECT set_config($1, $2, true)', [
        'app.departments',
        ctx.departments.join(',')
      ]);
      await client.query("SELECT set_config('app.portal_event_id', '', true)");
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async withPublicPortalContext<T>(
    ctx: PublicPortalDbContext,
    fn: (client: pg.PoolClient) => Promise<T>
  ): Promise<T> {
    const client = await this.appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.mode', 'PUBLIC_PORTAL', true)");
      await client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', ctx.tenantId]);
      await client.query('SELECT set_config($1, $2, true)', ['app.portal_event_id', ctx.eventId]);
      await client.query("SELECT set_config('app.user_id', '', true)");
      await client.query("SELECT set_config('app.org_role', '', true)");
      await client.query("SELECT set_config('app.departments', '', true)");
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.appPool.end();
    await this.adminPool.end();
  }
}
