import type { PoolClient } from 'pg';

function escapePgLiteral(val: string): string {
  return `'${val.replace(/'/g, "''")}'`;
}

export async function runMigrations(
  adminClient: PoolClient,
  appRolePassword: string
): Promise<void> {
  await adminClient.query('BEGIN');
  try {
    await adminClient.query('CREATE EXTENSION IF NOT EXISTS pgcrypto;');

    await adminClient.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'convocation_app') THEN
          EXECUTE 'CREATE ROLE convocation_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD ' || ${escapePgLiteral(escapePgLiteral(appRolePassword))};
        ELSE
          EXECUTE 'ALTER ROLE convocation_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD ' || ${escapePgLiteral(escapePgLiteral(appRolePassword))};
        END IF;
      END
      $$;
    `);

    // Session Context Helper Functions
    await adminClient.query(`
      CREATE OR REPLACE FUNCTION app_current_mode() RETURNS text
      LANGUAGE sql STABLE AS $$
        SELECT COALESCE(NULLIF(current_setting('app.mode', true), ''), 'NONE');
      $$;

      CREATE OR REPLACE FUNCTION app_current_tenant_id() RETURNS uuid
      LANGUAGE plpgsql STABLE AS $$
      DECLARE
        raw_val text;
      BEGIN
        raw_val := NULLIF(current_setting('app.tenant_id', true), '');
        IF raw_val IS NULL THEN
          RETURN NULL;
        END IF;
        RETURN raw_val::uuid;
      EXCEPTION WHEN OTHERS THEN
        RETURN NULL;
      END;
      $$;

      CREATE OR REPLACE FUNCTION app_current_user_id() RETURNS uuid
      LANGUAGE plpgsql STABLE AS $$
      DECLARE
        raw_val text;
      BEGIN
        raw_val := NULLIF(current_setting('app.user_id', true), '');
        IF raw_val IS NULL THEN
          RETURN NULL;
        END IF;
        RETURN raw_val::uuid;
      EXCEPTION WHEN OTHERS THEN
        RETURN NULL;
      END;
      $$;

      CREATE OR REPLACE FUNCTION app_current_portal_event_id() RETURNS uuid
      LANGUAGE plpgsql STABLE AS $$
      DECLARE
        raw_val text;
      BEGIN
        raw_val := NULLIF(current_setting('app.portal_event_id', true), '');
        IF raw_val IS NULL THEN
          RETURN NULL;
        END IF;
        RETURN raw_val::uuid;
      EXCEPTION WHEN OTHERS THEN
        RETURN NULL;
      END;
      $$;

      CREATE OR REPLACE FUNCTION app_has_department(p_dept text) RETURNS boolean
      LANGUAGE sql STABLE AS $$
        SELECT p_dept = ANY(
          string_to_array(COALESCE(NULLIF(current_setting('app.departments', true), ''), ''), ',')
        );
      $$;
    `);

    // Core Permanent Organisational & Auth Tables
    await adminClient.query(`
      CREATE TABLE IF NOT EXISTS organisations (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name text NOT NULL,
        slug text NOT NULL UNIQUE,
        wrapped_dek text NOT NULL,
        portal_tagline text NOT NULL DEFAULT 'Official Delegate & Workforce Accreditation Portal',
        primary_color_hex text NOT NULL DEFAULT '#0f766e',
        custom_portal_enabled boolean NOT NULL DEFAULT true,
        subscription_plan text NOT NULL DEFAULT 'ANNUAL_ENTERPRISE_MULTI_CAMP',
        sms_credits_balance integer NOT NULL DEFAULT 5000 CHECK (sms_credits_balance >= 0),
        whatsapp_credits_balance integer NOT NULL DEFAULT 5000 CHECK (whatsapp_credits_balance >= 0),
        audit_seq bigint NOT NULL DEFAULT 0,
        last_audit_hash text NOT NULL DEFAULT 'GENESIS',
        created_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS users (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        email text NOT NULL,
        full_name text NOT NULL,
        password_hash text NOT NULL,
        org_role text NOT NULL,
        is_active boolean NOT NULL DEFAULT true,
        totp_secret_ciphertext text,
        totp_enabled boolean NOT NULL DEFAULT false,
        last_totp_step bigint,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (tenant_id, email)
      );

      CREATE TABLE IF NOT EXISTS user_department_memberships (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        department_code text NOT NULL,
        department_role text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (tenant_id, user_id, department_code)
      );

      CREATE TABLE IF NOT EXISTS refresh_tokens (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        family_id uuid NOT NULL,
        token_hash text NOT NULL UNIQUE,
        revoked_at timestamptz,
        replaced_by_id uuid,
        expires_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS consumed_step_up_tokens (
        jti text PRIMARY KEY,
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        purpose text NOT NULL,
        consumed_at timestamptz NOT NULL DEFAULT now(),
        expires_at timestamptz NOT NULL
      );

      CREATE TABLE IF NOT EXISTS standing_departments (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        department_code text NOT NULL,
        display_name text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (tenant_id, department_code)
      );

      CREATE TABLE IF NOT EXISTS venues (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        name text NOT NULL,
        code text NOT NULL,
        category text NOT NULL,
        campus_name text NOT NULL,
        capacity integer NOT NULL CHECK (capacity > 0),
        accessibility_notes text,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (tenant_id, code)
      );

      CREATE TABLE IF NOT EXISTS hostel_rooms (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        venue_id uuid NOT NULL REFERENCES venues(id) ON DELETE CASCADE,
        room_label text NOT NULL,
        gender_allocation text NOT NULL,
        bed_capacity integer NOT NULL CHECK (bed_capacity > 0),
        is_accessible boolean NOT NULL DEFAULT false,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (venue_id, room_label)
      );

      CREATE TABLE IF NOT EXISTS sop_procedures (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        department_code text NOT NULL,
        title text NOT NULL,
        checklist_items jsonb NOT NULL DEFAULT '[]'::jsonb,
        version_label text NOT NULL DEFAULT 'v1.0',
        created_at timestamptz NOT NULL DEFAULT now()
      );
    `);

    // Events / Conventions & Multi-Venue Sessions
    await adminClient.query(`
      CREATE TABLE IF NOT EXISTS events (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        name text NOT NULL,
        slug text NOT NULL,
        theme text,
        start_date date NOT NULL,
        end_date date NOT NULL,
        expected_attendance integer NOT NULL CHECK (expected_attendance > 0),
        active_departments text[] NOT NULL,
        public_registration_open boolean NOT NULL DEFAULT true,
        badge_public_key_spki text NOT NULL,
        badge_private_key_ciphertext text NOT NULL,
        cloned_from_event_id uuid REFERENCES events(id) ON DELETE SET NULL,
        status text NOT NULL DEFAULT 'ACTIVE',
        created_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (tenant_id, slug)
      );

      CREATE TABLE IF NOT EXISTS event_venues (
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        venue_id uuid NOT NULL REFERENCES venues(id) ON DELETE CASCADE,
        PRIMARY KEY (event_id, venue_id)
      );

      CREATE TABLE IF NOT EXISTS event_sessions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        venue_id uuid NOT NULL REFERENCES venues(id) ON DELETE RESTRICT,
        title text NOT NULL,
        session_date date NOT NULL,
        day_number integer NOT NULL CHECK (day_number >= 1),
        period text NOT NULL,
        starts_at timestamptz NOT NULL,
        ends_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
    `);

    // Pillar 1: Delegates, Badges, Protocol Confidential Notes & Attendance
    await adminClient.query(`
      CREATE TABLE IF NOT EXISTS delegates (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        badge_code text NOT NULL,
        full_name text NOT NULL,
        phone_ciphertext text NOT NULL,
        email text,
        gender text NOT NULL,
        branch_or_church text NOT NULL,
        category text NOT NULL DEFAULT 'DELEGATE',
        accreditation_status text NOT NULL DEFAULT 'APPROVED',
        requires_accommodation boolean NOT NULL DEFAULT false,
        special_needs_note text,
        registration_channel text NOT NULL DEFAULT 'WORKSPACE',
        group_batch_ref text,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (event_id, badge_code)
      );

      CREATE TABLE IF NOT EXISTS badges (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        subject_type text NOT NULL,
        subject_id uuid NOT NULL,
        badge_code text NOT NULL,
        category text NOT NULL,
        holder_name text NOT NULL,
        group_label text NOT NULL,
        qr_token text NOT NULL,
        is_revoked boolean NOT NULL DEFAULT false,
        revoked_reason text,
        revoked_at timestamptz,
        issued_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS protocol_confidential_notes (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        delegate_id uuid NOT NULL REFERENCES delegates(id) ON DELETE CASCADE,
        clearance_level text NOT NULL,
        security_itinerary_ciphertext text NOT NULL,
        recorded_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (event_id, delegate_id)
      );

      CREATE TABLE IF NOT EXISTS attendance_checkins (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        session_id uuid NOT NULL REFERENCES event_sessions(id) ON DELETE CASCADE,
        venue_id uuid NOT NULL REFERENCES venues(id) ON DELETE RESTRICT,
        badge_id uuid NOT NULL REFERENCES badges(id) ON DELETE RESTRICT,
        subject_id uuid NOT NULL,
        subject_category text NOT NULL,
        gate_label text NOT NULL DEFAULT 'MAIN-GATE',
        source_mode text NOT NULL DEFAULT 'ONLINE',
        checked_in_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        checked_in_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (session_id, badge_id)
      );
    `);

    // Pillar 2: Volunteers & Workforce Management
    await adminClient.query(`
      CREATE TABLE IF NOT EXISTS standing_volunteers (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        full_name text NOT NULL,
        phone_ciphertext text NOT NULL,
        email text,
        home_branch_or_church text NOT NULL,
        primary_skill text NOT NULL,
        preferred_department text NOT NULL,
        verification_status text NOT NULL DEFAULT 'PENDING',
        verification_note text,
        emergency_contact_ciphertext text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS volunteer_deployments (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        volunteer_id uuid NOT NULL REFERENCES standing_volunteers(id) ON DELETE CASCADE,
        department_code text NOT NULL,
        team_name text NOT NULL,
        role_title text NOT NULL,
        is_team_leader boolean NOT NULL DEFAULT false,
        badge_id uuid REFERENCES badges(id) ON DELETE SET NULL,
        deployed_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (event_id, volunteer_id)
      );

      CREATE TABLE IF NOT EXISTS duty_shifts (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        department_code text NOT NULL,
        team_name text NOT NULL,
        venue_id uuid NOT NULL REFERENCES venues(id) ON DELETE RESTRICT,
        shift_title text NOT NULL,
        shift_date date NOT NULL,
        starts_at timestamptz NOT NULL,
        ends_at timestamptz NOT NULL,
        required_headcount integer NOT NULL CHECK (required_headcount >= 1),
        created_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS duty_shift_assignments (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        shift_id uuid NOT NULL REFERENCES duty_shifts(id) ON DELETE CASCADE,
        deployment_id uuid NOT NULL REFERENCES volunteer_deployments(id) ON DELETE CASCADE,
        attendance_status text NOT NULL DEFAULT 'ASSIGNED',
        checked_in_at timestamptz,
        UNIQUE (shift_id, deployment_id)
      );
    `);

    // Pillar 3: Accommodation & Transportation
    await adminClient.query(`
      CREATE TABLE IF NOT EXISTS accommodation_requests (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        delegate_id uuid NOT NULL REFERENCES delegates(id) ON DELETE CASCADE,
        priority_tier text NOT NULL DEFAULT 'STANDARD',
        requested_nights integer NOT NULL CHECK (requested_nights >= 1),
        accessibility_requirement text,
        status text NOT NULL DEFAULT 'PENDING',
        allocated_room_id uuid REFERENCES hostel_rooms(id) ON DELETE SET NULL,
        allocated_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (event_id, delegate_id)
      );

      CREATE TABLE IF NOT EXISTS transport_schedules (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        route_title text NOT NULL,
        vehicle_plate_or_code text NOT NULL,
        vehicle_type text NOT NULL,
        seat_capacity integer NOT NULL CHECK (seat_capacity >= 1),
        origin_label text NOT NULL,
        destination_venue_id uuid NOT NULL REFERENCES venues(id) ON DELETE RESTRICT,
        departure_at timestamptz NOT NULL,
        driver_name text NOT NULL,
        driver_phone text NOT NULL,
        status text NOT NULL DEFAULT 'SCHEDULED',
        actual_timestamp timestamptz,
        created_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS transport_manifest_passengers (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        schedule_id uuid NOT NULL REFERENCES transport_schedules(id) ON DELETE CASCADE,
        delegate_id uuid NOT NULL REFERENCES delegates(id) ON DELETE CASCADE,
        direction text NOT NULL,
        special_transport_requirement text,
        boarded_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (schedule_id, delegate_id)
      );
    `);

    // Pillar 4: Event Command Centre (Status, Incidents, Medical, Lost&Found, Facility, Comms)
    await adminClient.query(`
      CREATE TABLE IF NOT EXISTS department_status_reports (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        department_code text NOT NULL,
        status text NOT NULL DEFAULT 'REPORTING_PENDING',
        headline text NOT NULL DEFAULT 'Awaiting operational check-in',
        active_headcount integer NOT NULL DEFAULT 0,
        open_blockers_count integer NOT NULL DEFAULT 0,
        updated_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        updated_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (event_id, department_code)
      );

      CREATE TABLE IF NOT EXISTS incidents (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        venue_id uuid NOT NULL REFERENCES venues(id) ON DELETE RESTRICT,
        category text NOT NULL,
        severity text NOT NULL,
        status text NOT NULL DEFAULT 'OPEN',
        title text NOT NULL,
        operational_summary text NOT NULL,
        resolution_summary text,
        reported_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS security_confidential_notes (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        incident_id uuid NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
        witness_notes_ciphertext text NOT NULL,
        recorded_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (incident_id)
      );

      CREATE TABLE IF NOT EXISTS medical_dispatch_tickets (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        venue_id uuid NOT NULL REFERENCES venues(id) ON DELETE RESTRICT,
        severity text NOT NULL,
        dispatch_zone_summary text NOT NULL,
        status text NOT NULL DEFAULT 'DISPATCHED',
        created_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS medical_confidential_cases (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        ticket_id uuid NOT NULL UNIQUE REFERENCES medical_dispatch_tickets(id) ON DELETE CASCADE,
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        patient_name_ciphertext text NOT NULL,
        patient_age_group text NOT NULL,
        clinical_triage_ciphertext text NOT NULL,
        treatment_ciphertext text,
        recorded_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS lost_and_found_items (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        venue_id uuid NOT NULL REFERENCES venues(id) ON DELETE RESTRICT,
        item_type text NOT NULL,
        item_description text NOT NULL,
        reporter_contact text NOT NULL,
        status text NOT NULL DEFAULT 'OPEN',
        claimant_summary text,
        created_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS facility_issues (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        venue_id uuid NOT NULL REFERENCES venues(id) ON DELETE RESTRICT,
        issue_type text NOT NULL,
        severity text NOT NULL,
        status text NOT NULL DEFAULT 'OPEN',
        description text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS emergency_broadcast_logs (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        channel text NOT NULL,
        audience_scope text NOT NULL,
        recipient_count integer NOT NULL,
        sms_credits_used integer NOT NULL DEFAULT 0,
        whatsapp_credits_used integer NOT NULL DEFAULT 0,
        provider_receipt_id text NOT NULL,
        message_body text NOT NULL,
        sent_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
    `);

    // Pillar 5: Welfare & Resource Distribution
    await adminClient.query(`
      CREATE TABLE IF NOT EXISTS welfare_inventory_items (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        sku_code text NOT NULL,
        item_name text NOT NULL,
        category text NOT NULL,
        unit_label text NOT NULL DEFAULT 'packs',
        initial_quantity integer NOT NULL CHECK (initial_quantity >= 0),
        remaining_quantity integer NOT NULL CHECK (remaining_quantity >= 0),
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (event_id, sku_code)
      );

      CREATE TABLE IF NOT EXISTS welfare_department_allocations (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        inventory_item_id uuid NOT NULL REFERENCES welfare_inventory_items(id) ON DELETE CASCADE,
        target_department_code text NOT NULL,
        quantity integer NOT NULL CHECK (quantity > 0),
        purpose_note text NOT NULL,
        allocated_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS welfare_distributions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        inventory_item_id uuid NOT NULL REFERENCES welfare_inventory_items(id) ON DELETE RESTRICT,
        badge_id uuid NOT NULL REFERENCES badges(id) ON DELETE RESTRICT,
        subject_id uuid NOT NULL,
        distribution_window text NOT NULL,
        quantity integer NOT NULL CHECK (quantity > 0),
        venue_id uuid NOT NULL REFERENCES venues(id) ON DELETE RESTRICT,
        source_mode text NOT NULL DEFAULT 'ONLINE',
        distributed_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        distributed_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (inventory_item_id, badge_id, distribution_window)
      );

      CREATE TABLE IF NOT EXISTS welfare_confidential_requests (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        request_category text NOT NULL,
        beneficiary_name_ciphertext text NOT NULL,
        beneficiary_phone_ciphertext text NOT NULL,
        case_notes_ciphertext text NOT NULL,
        approved_relief_amount_minor bigint NOT NULL DEFAULT 0 CHECK (approved_relief_amount_minor >= 0),
        status text NOT NULL DEFAULT 'APPROVED',
        recorded_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
    `);

    // Pillar 6: Budgets, Expenditures, Offline Sync Receipts & Hash-Chained Audit Ledger
    await adminClient.query(`
      CREATE TABLE IF NOT EXISTS budget_lines (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        department_code text NOT NULL,
        line_title text NOT NULL,
        currency_code text NOT NULL DEFAULT 'NGN',
        allocated_amount_minor bigint NOT NULL CHECK (allocated_amount_minor >= 0),
        spent_approved_minor bigint NOT NULL DEFAULT 0 CHECK (spent_approved_minor >= 0),
        created_at timestamptz NOT NULL DEFAULT now()
      );

      CREATE TABLE IF NOT EXISTS expenditure_records (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        budget_line_id uuid NOT NULL REFERENCES budget_lines(id) ON DELETE CASCADE,
        department_code text NOT NULL,
        vendor_or_payee text NOT NULL,
        description text NOT NULL,
        amount_minor bigint NOT NULL CHECK (amount_minor > 0),
        receipt_reference text NOT NULL,
        approval_status text NOT NULL DEFAULT 'PENDING',
        approved_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        review_note text,
        created_at timestamptz NOT NULL DEFAULT now(),
        reviewed_at timestamptz
      );

      CREATE TABLE IF NOT EXISTS offline_sync_receipts (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        client_mutation_id uuid NOT NULL,
        mutation_type text NOT NULL,
        device_label text NOT NULL,
        outcome text NOT NULL,
        detail text NOT NULL,
        synced_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        client_recorded_at timestamptz NOT NULL,
        server_processed_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (tenant_id, client_mutation_id)
      );

      CREATE TABLE IF NOT EXISTS audit_events (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        sequence_no bigint NOT NULL,
        prev_hash text NOT NULL,
        entry_hash text NOT NULL,
        actor_user_id uuid,
        department_code text,
        action text NOT NULL,
        target_type text NOT NULL,
        target_id text NOT NULL,
        metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (tenant_id, sequence_no)
      );
    `);

    // WhatsApp Two-Way Delegate Self-Service Engagement
    await adminClient.query(`
      -- Keyed, tenant-scoped blind index so inbound messages can be matched to a
      -- delegate without storing/querying the plaintext phone (which is encrypted).
      ALTER TABLE delegates ADD COLUMN IF NOT EXISTS phone_blind_index text;
      CREATE INDEX IF NOT EXISTS idx_delegates_phone_blind_index
        ON delegates (tenant_id, event_id, phone_blind_index);

      -- Globally-unique keyword that routes an inbound message (on one shared
      -- WhatsApp number) to the owning event/tenant.
      ALTER TABLE events ADD COLUMN IF NOT EXISTS whatsapp_keyword text;
      CREATE UNIQUE INDEX IF NOT EXISTS uq_events_whatsapp_keyword
        ON events (whatsapp_keyword) WHERE whatsapp_keyword IS NOT NULL;

      CREATE TABLE IF NOT EXISTS whatsapp_inbound_messages (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        from_phone_blind_index text NOT NULL,
        provider_message_id text NOT NULL DEFAULT '',
        inbound_text text NOT NULL,
        intent text NOT NULL,
        matched_delegate_id uuid REFERENCES delegates(id) ON DELETE SET NULL,
        reply_body text NOT NULL,
        whatsapp_credits_used integer NOT NULL DEFAULT 0,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_whatsapp_inbound_event
        ON whatsapp_inbound_messages (tenant_id, event_id, created_at DESC);
    `);

    // ========================================================================
    // Wave 2 feature schema: child-safety, live bus GPS, vendors, multi-language,
    // volunteer self-service. Column additions are idempotent (IF NOT EXISTS).
    // ========================================================================
    await adminClient.query(`
      -- Multi-language delegate comms: stored WhatsApp/portal language preference.
      ALTER TABLE delegates ADD COLUMN IF NOT EXISTS preferred_language text NOT NULL DEFAULT 'EN';
      -- Child-safety: minor flag (a guarded delegate).
      ALTER TABLE delegates ADD COLUMN IF NOT EXISTS is_minor boolean NOT NULL DEFAULT false;

      -- Venue geolocation powers live bus-ETA estimates to a destination.
      ALTER TABLE venues ADD COLUMN IF NOT EXISTS latitude double precision;
      ALTER TABLE venues ADD COLUMN IF NOT EXISTS longitude double precision;

      -- Volunteer safeguarding clearance (child-safety) + self-service access token.
      ALTER TABLE standing_volunteers ADD COLUMN IF NOT EXISTS safeguarding_status text NOT NULL DEFAULT 'NOT_SUBMITTED';
      ALTER TABLE standing_volunteers ADD COLUMN IF NOT EXISTS safeguarding_reference text;
      ALTER TABLE standing_volunteers ADD COLUMN IF NOT EXISTS safeguarding_cleared_until date;
      ALTER TABLE standing_volunteers ADD COLUMN IF NOT EXISTS safeguarding_updated_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE standing_volunteers ADD COLUMN IF NOT EXISTS safeguarding_updated_at timestamptz;
      ALTER TABLE standing_volunteers ADD COLUMN IF NOT EXISTS self_service_token text;
      CREATE UNIQUE INDEX IF NOT EXISTS uq_standing_volunteers_self_token
        ON standing_volunteers (self_service_token) WHERE self_service_token IS NOT NULL;

      -- Volunteer recognition points accrue on a deployment.
      ALTER TABLE volunteer_deployments ADD COLUMN IF NOT EXISTS recognition_points integer NOT NULL DEFAULT 0 CHECK (recognition_points >= 0);

      -- Live bus GPS: per-run driver token + latest ping snapshot for the map.
      ALTER TABLE transport_schedules ADD COLUMN IF NOT EXISTS driver_ping_token text;
      CREATE UNIQUE INDEX IF NOT EXISTS uq_transport_schedules_driver_token
        ON transport_schedules (driver_ping_token) WHERE driver_ping_token IS NOT NULL;
      ALTER TABLE transport_schedules ADD COLUMN IF NOT EXISTS last_latitude double precision;
      ALTER TABLE transport_schedules ADD COLUMN IF NOT EXISTS last_longitude double precision;
      ALTER TABLE transport_schedules ADD COLUMN IF NOT EXISTS last_speed_kph double precision;
      ALTER TABLE transport_schedules ADD COLUMN IF NOT EXISTS last_ping_at timestamptz;

      -- Child-safety: guardianship links + guarded minor movement log.
      CREATE TABLE IF NOT EXISTS minor_guardianships (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        minor_delegate_id uuid NOT NULL REFERENCES delegates(id) ON DELETE CASCADE,
        guardian_delegate_id uuid NOT NULL REFERENCES delegates(id) ON DELETE CASCADE,
        guardian_badge_id uuid NOT NULL REFERENCES badges(id) ON DELETE CASCADE,
        relationship text NOT NULL,
        created_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (event_id, minor_delegate_id)
      );

      CREATE TABLE IF NOT EXISTS minor_presence_events (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        minor_delegate_id uuid NOT NULL REFERENCES delegates(id) ON DELETE CASCADE,
        guardian_delegate_id uuid NOT NULL REFERENCES delegates(id) ON DELETE CASCADE,
        guardian_badge_id uuid NOT NULL REFERENCES badges(id) ON DELETE RESTRICT,
        venue_id uuid NOT NULL REFERENCES venues(id) ON DELETE RESTRICT,
        direction text NOT NULL,
        note text,
        recorded_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        recorded_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_minor_presence_event
        ON minor_presence_events (tenant_id, event_id, minor_delegate_id, recorded_at DESC);

      -- Vendor / stall accreditation & allocation.
      CREATE TABLE IF NOT EXISTS event_vendors (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        business_name text NOT NULL,
        contact_name text NOT NULL,
        contact_phone text NOT NULL,
        category text NOT NULL DEFAULT 'OTHER',
        accreditation_status text NOT NULL DEFAULT 'PENDING',
        commission_rate_bps integer NOT NULL DEFAULT 0 CHECK (commission_rate_bps >= 0 AND commission_rate_bps <= 10000),
        stall_label text,
        allocated_venue_id uuid REFERENCES venues(id) ON DELETE SET NULL,
        allocated_at timestamptz,
        created_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (event_id, business_name)
      );

      CREATE TABLE IF NOT EXISTS vendor_commission_records (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        vendor_id uuid NOT NULL REFERENCES event_vendors(id) ON DELETE CASCADE,
        period_label text NOT NULL,
        gross_amount_minor bigint NOT NULL CHECK (gross_amount_minor >= 0),
        commission_amount_minor bigint NOT NULL CHECK (commission_amount_minor >= 0),
        note text,
        recorded_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_vendor_commission_vendor
        ON vendor_commission_records (tenant_id, vendor_id, created_at DESC);

      -- Live bus GPS ping history (append-only in practice; latest snapshot also
      -- denormalised onto transport_schedules for fast map reads).
      CREATE TABLE IF NOT EXISTS transport_location_pings (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        schedule_id uuid NOT NULL REFERENCES transport_schedules(id) ON DELETE CASCADE,
        latitude double precision NOT NULL,
        longitude double precision NOT NULL,
        speed_kph double precision,
        recorded_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_transport_pings_schedule
        ON transport_location_pings (tenant_id, schedule_id, recorded_at DESC);

      -- Volunteer self-service: availability windows + shift swap requests.
      CREATE TABLE IF NOT EXISTS volunteer_availability (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        volunteer_id uuid NOT NULL REFERENCES standing_volunteers(id) ON DELETE CASCADE,
        unavailable_from timestamptz NOT NULL,
        unavailable_to timestamptz NOT NULL,
        note text,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS idx_volunteer_availability_event
        ON volunteer_availability (tenant_id, event_id, volunteer_id);

      CREATE TABLE IF NOT EXISTS shift_swap_requests (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
        event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
        shift_id uuid NOT NULL REFERENCES duty_shifts(id) ON DELETE CASCADE,
        requesting_deployment_id uuid NOT NULL REFERENCES volunteer_deployments(id) ON DELETE CASCADE,
        status text NOT NULL DEFAULT 'OPEN',
        reason text,
        resolution_note text,
        resolved_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        resolved_at timestamptz
      );
      CREATE INDEX IF NOT EXISTS idx_shift_swap_event
        ON shift_swap_requests (tenant_id, event_id, status);
    `);

    // Canonical audit metadata column: stores the EXACT HMAC-signed canonical JSON
    // string, so chain verification never depends on a jsonb round-trip (which can
    // renormalise numbers/keys and silently break the integrity check).
    await adminClient.query(
      'ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS metadata_canonical text;'
    );

    // WORM Append-Only Enforcement Triggers on audit_events and offline_sync_receipts
    await adminClient.query(`
      CREATE OR REPLACE FUNCTION prevent_worm_mutation() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'WORM violation: % is append-only and cannot be modified or deleted', TG_TABLE_NAME;
      END;
      $$;

      DROP TRIGGER IF EXISTS trg_audit_events_worm ON audit_events;
      CREATE TRIGGER trg_audit_events_worm
      BEFORE UPDATE OR DELETE ON audit_events
      FOR EACH ROW EXECUTE FUNCTION prevent_worm_mutation();

      DROP TRIGGER IF EXISTS trg_offline_sync_receipts_worm ON offline_sync_receipts;
      CREATE TRIGGER trg_offline_sync_receipts_worm
      BEFORE UPDATE OR DELETE ON offline_sync_receipts
      FOR EACH ROW EXECUTE FUNCTION prevent_worm_mutation();
    `);

    // Audited SECURITY DEFINER Helpers for Pre-Auth Lookup, Audit Chain Locking & Privacy-Safe Executive Rollups
    await adminClient.query(`
      CREATE OR REPLACE FUNCTION lookup_org_for_auth(p_slug text)
      RETURNS TABLE (
        id uuid,
        name text,
        slug text,
        wrapped_dek text,
        primary_color_hex text
      )
      LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
        SELECT o.id, o.name, o.slug, o.wrapped_dek, o.primary_color_hex
        FROM organisations o
        WHERE o.slug = lower(trim(p_slug))
        LIMIT 1;
      $$;

      CREATE OR REPLACE FUNCTION lookup_public_portal_event(p_org_slug text, p_event_slug text)
      RETURNS TABLE (
        tenant_id uuid,
        org_name text,
        org_slug text,
        portal_tagline text,
        primary_color_hex text,
        wrapped_dek text,
        event_id uuid,
        event_name text,
        event_slug text,
        theme text,
        start_date text,
        end_date text,
        expected_attendance integer,
        badge_public_key_spki text,
        badge_private_key_ciphertext text
      )
      LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
        SELECT
          o.id AS tenant_id,
          o.name AS org_name,
          o.slug AS org_slug,
          o.portal_tagline,
          o.primary_color_hex,
          o.wrapped_dek,
          e.id AS event_id,
          e.name AS event_name,
          e.slug AS event_slug,
          e.theme,
          e.start_date::text,
          e.end_date::text,
          e.expected_attendance,
          e.badge_public_key_spki,
          e.badge_private_key_ciphertext
        FROM organisations o
        JOIN events e ON e.tenant_id = o.id
        WHERE o.slug = lower(trim(p_org_slug))
          AND e.slug = lower(trim(p_event_slug))
          AND o.custom_portal_enabled = true
          AND e.public_registration_open = true
          AND e.status = 'ACTIVE'
        LIMIT 1;
      $$;

      CREATE OR REPLACE FUNCTION list_public_portal_events()
      RETURNS TABLE (
        org_name text,
        org_slug text,
        portal_tagline text,
        primary_color_hex text,
        event_name text,
        event_slug text,
        theme text,
        start_date text,
        end_date text,
        expected_attendance integer
      )
      LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
        SELECT
          o.name AS org_name,
          o.slug AS org_slug,
          o.portal_tagline,
          o.primary_color_hex,
          e.name AS event_name,
          e.slug AS event_slug,
          e.theme,
          e.start_date::text,
          e.end_date::text,
          e.expected_attendance
        FROM organisations o
        JOIN events e ON e.tenant_id = o.id
        WHERE o.custom_portal_enabled = true
          AND e.public_registration_open = true
          AND e.status = 'ACTIVE'
          AND e.end_date >= current_date
        ORDER BY e.start_date ASC
        LIMIT 200;
      $$;

      CREATE OR REPLACE FUNCTION acquire_audit_chain_head(p_tenant_id uuid)
      RETURNS TABLE (next_seq bigint, prev_hash text)
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
      DECLARE
        v_seq bigint;
        v_hash text;
      BEGIN
        IF app_current_tenant_id() IS DISTINCT FROM p_tenant_id THEN
          RAISE EXCEPTION 'Tenant mismatch acquiring audit chain head';
        END IF;
        SELECT o.audit_seq + 1, o.last_audit_hash
        INTO v_seq, v_hash
        FROM organisations o
        WHERE o.id = p_tenant_id
        FOR UPDATE;

        IF v_seq IS NULL THEN
          RAISE EXCEPTION 'Organisation not found for audit ledger';
        END IF;

        next_seq := v_seq;
        prev_hash := v_hash;
        RETURN NEXT;
      END;
      $$;

      CREATE OR REPLACE FUNCTION commit_audit_chain_head(
        p_tenant_id uuid,
        p_seq bigint,
        p_entry_hash text
      ) RETURNS void
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
      BEGIN
        IF app_current_tenant_id() IS DISTINCT FROM p_tenant_id THEN
          RAISE EXCEPTION 'Tenant mismatch committing audit chain head';
        END IF;
        UPDATE organisations
        SET audit_seq = p_seq,
            last_audit_hash = p_entry_hash
        WHERE id = p_tenant_id;
      END;
      $$;

      -- Principle #4 Privacy-Safe Executive Rollup:
      -- Returns aggregated KPIs across confidential Medical & Welfare tables without
      -- EVER exposing individual rows, names, or encrypted clinical/hardship notes.
      CREATE OR REPLACE FUNCTION get_executive_confidential_rollups(p_event_id uuid)
      RETURNS jsonb
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
      DECLARE
        v_tenant_id uuid;
        v_med_total bigint;
        v_med_open bigint;
        v_med_critical bigint;
        v_med_by_age jsonb;
        v_welfare_cases bigint;
        v_welfare_relief_minor bigint;
        v_welfare_by_cat jsonb;
      BEGIN
        IF app_current_mode() <> 'WORKSPACE' THEN
          RAISE EXCEPTION 'Executive rollups require authenticated workspace session';
        END IF;
        v_tenant_id := app_current_tenant_id();
        IF NOT EXISTS (
          SELECT 1 FROM events e WHERE e.id = p_event_id AND e.tenant_id = v_tenant_id
        ) THEN
          RAISE EXCEPTION 'Event not found in active tenant';
        END IF;

        SELECT
          COUNT(*),
          COUNT(*) FILTER (WHERE status NOT IN ('STABILIZED', 'CLOSED')),
          COUNT(*) FILTER (WHERE severity IN ('HIGH', 'CRITICAL'))
        INTO v_med_total, v_med_open, v_med_critical
        FROM medical_dispatch_tickets
        WHERE tenant_id = v_tenant_id AND event_id = p_event_id;

        SELECT COALESCE(jsonb_object_agg(patient_age_group, cnt), '{}'::jsonb)
        INTO v_med_by_age
        FROM (
          SELECT patient_age_group, COUNT(*)::bigint AS cnt
          FROM medical_confidential_cases
          WHERE tenant_id = v_tenant_id AND event_id = p_event_id
          GROUP BY patient_age_group
        ) sub;

        SELECT
          COUNT(*),
          COALESCE(SUM(approved_relief_amount_minor), 0)
        INTO v_welfare_cases, v_welfare_relief_minor
        FROM welfare_confidential_requests
        WHERE tenant_id = v_tenant_id AND event_id = p_event_id;

        SELECT COALESCE(jsonb_object_agg(request_category, cnt), '{}'::jsonb)
        INTO v_welfare_by_cat
        FROM (
          SELECT request_category, COUNT(*)::bigint AS cnt
          FROM welfare_confidential_requests
          WHERE tenant_id = v_tenant_id AND event_id = p_event_id
          GROUP BY request_category
        ) sub2;

        RETURN jsonb_build_object(
          'medical', jsonb_build_object(
            'totalCases', v_med_total,
            'activeOpenCases', v_med_open,
            'highOrCriticalCases', v_med_critical,
            'casesByAgeGroup', v_med_by_age,
            'privacyBoundary', 'AGGREGATED_ONLY_PII_REDACTED'
          ),
          'confidentialWelfare', jsonb_build_object(
            'totalRequests', v_welfare_cases,
            'approvedReliefAmountMinor', v_welfare_relief_minor,
            'requestsByCategory', v_welfare_by_cat,
            'privacyBoundary', 'AGGREGATED_ONLY_PII_REDACTED'
          )
        );
      END;
      $$;
    `);

    // WhatsApp inbound routing helpers (SECURITY DEFINER, owner = superuser so
    // they bypass RLS; every function enforces tenant/event scoping via explicit
    // params and never trusts ambient session context — mirrors the public
    // portal lookup pattern). The inbound webhook is unauthenticated, so all
    // operational reads/writes for it go through these functions.
    await adminClient.query(`
      CREATE OR REPLACE FUNCTION resolve_whatsapp_event(p_keyword text)
      RETURNS TABLE (
        tenant_id uuid,
        event_id uuid,
        event_name text,
        org_name text,
        wrapped_dek text,
        whatsapp_credits integer
      )
      LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
        SELECT o.id AS tenant_id, e.id AS event_id, e.name AS event_name,
               o.name AS org_name, o.wrapped_dek, o.whatsapp_credits_balance
        FROM events e
        JOIN organisations o ON o.id = e.tenant_id
        WHERE e.whatsapp_keyword = upper(trim(p_keyword))
          AND e.status = 'ACTIVE'
        LIMIT 1;
      $$;

      CREATE OR REPLACE FUNCTION whatsapp_delegate_summary(p_event_id uuid, p_blind_index text)
      RETURNS jsonb
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
      DECLARE
        v_tenant uuid;
        v_delegate_id uuid;
        v_full_name text;
        v_lang text;
        v_acc jsonb;
        v_bus jsonb;
      BEGIN
        IF p_blind_index IS NULL OR p_blind_index = '' THEN RETURN NULL; END IF;
        SELECT tenant_id INTO v_tenant FROM events WHERE id = p_event_id;
        IF v_tenant IS NULL THEN RETURN NULL; END IF;

        SELECT id, full_name, COALESCE(preferred_language, 'EN')
        INTO v_delegate_id, v_full_name, v_lang
        FROM delegates
        WHERE tenant_id = v_tenant AND event_id = p_event_id
          AND phone_blind_index = p_blind_index
        ORDER BY created_at ASC
        LIMIT 1;

        IF v_delegate_id IS NULL THEN RETURN NULL; END IF;

        SELECT jsonb_build_object('roomLabel', hr.room_label, 'venueName', v.name, 'status', ar.status)
        INTO v_acc
        FROM accommodation_requests ar
        JOIN hostel_rooms hr ON hr.id = ar.allocated_room_id
        JOIN venues v ON v.id = hr.venue_id
        WHERE ar.tenant_id = v_tenant AND ar.event_id = p_event_id
          AND ar.delegate_id = v_delegate_id AND ar.allocated_room_id IS NOT NULL
        LIMIT 1;

        -- nextBus carries the latest live GPS snapshot + destination coords so the
        -- caller can compute a live ETA (null-safe when no ping/coords exist yet).
        SELECT jsonb_build_object(
                 'routeTitle', ts.route_title,
                 'departureAtIso', to_char(ts.departure_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
                 'destinationVenue', v.name,
                 'destinationLatitude', v.latitude,
                 'destinationLongitude', v.longitude,
                 'lastLatitude', ts.last_latitude,
                 'lastLongitude', ts.last_longitude,
                 'lastSpeedKph', ts.last_speed_kph,
                 'lastPingAtIso', CASE WHEN ts.last_ping_at IS NULL THEN NULL
                   ELSE to_char(ts.last_ping_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') END)
        INTO v_bus
        FROM transport_manifest_passengers tmp
        JOIN transport_schedules ts ON ts.id = tmp.schedule_id
        JOIN venues v ON v.id = ts.destination_venue_id
        WHERE tmp.tenant_id = v_tenant AND tmp.event_id = p_event_id
          AND tmp.delegate_id = v_delegate_id AND ts.departure_at >= now()
        ORDER BY ts.departure_at ASC
        LIMIT 1;

        RETURN jsonb_build_object(
          'delegateId', v_delegate_id,
          'fullName', v_full_name,
          'preferredLanguage', v_lang,
          'accommodation', v_acc,
          'nextBus', v_bus
        );
      END;
      $$;

      CREATE OR REPLACE FUNCTION whatsapp_event_schedule(p_event_id uuid)
      RETURNS jsonb
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
      DECLARE
        v_tenant uuid;
        v_sessions jsonb;
      BEGIN
        SELECT tenant_id INTO v_tenant FROM events WHERE id = p_event_id;
        IF v_tenant IS NULL THEN RETURN '[]'::jsonb; END IF;
        SELECT COALESCE(jsonb_agg(obj ORDER BY starts_at ASC), '[]'::jsonb)
        INTO v_sessions
        FROM (
          SELECT jsonb_build_object(
                   'title', s.title,
                   'venueName', v.name,
                   'startsAtIso', to_char(s.starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')) AS obj,
                 s.starts_at
          FROM event_sessions s
          JOIN venues v ON v.id = s.venue_id
          WHERE s.tenant_id = v_tenant AND s.event_id = p_event_id AND s.ends_at >= now()
          ORDER BY s.starts_at ASC
          LIMIT 5
        ) sub;
        RETURN v_sessions;
      END;
      $$;

      CREATE OR REPLACE FUNCTION whatsapp_commit_interaction(
        p_tenant_id uuid,
        p_event_id uuid,
        p_from_blind_index text,
        p_matched_delegate_id uuid,
        p_intent text,
        p_inbound_text text,
        p_reply_body text,
        p_provider_message_id text,
        p_lost_description text,
        p_charge_credit boolean
      ) RETURNS jsonb
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
      DECLARE
        v_remaining integer;
        v_charged integer := 0;
        v_lost_id uuid := NULL;
        v_venue uuid;
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM events WHERE id = p_event_id AND tenant_id = p_tenant_id) THEN
          RAISE EXCEPTION 'WhatsApp interaction tenant/event mismatch';
        END IF;

        IF p_charge_credit THEN
          UPDATE organisations
            SET whatsapp_credits_balance = whatsapp_credits_balance - 1
            WHERE id = p_tenant_id AND whatsapp_credits_balance > 0
            RETURNING whatsapp_credits_balance INTO v_remaining;
          IF FOUND THEN v_charged := 1; END IF;
        END IF;
        IF v_remaining IS NULL THEN
          SELECT whatsapp_credits_balance INTO v_remaining FROM organisations WHERE id = p_tenant_id;
        END IF;

        IF p_intent = 'LOST' AND p_lost_description IS NOT NULL
           AND length(trim(p_lost_description)) > 0 THEN
          SELECT venue_id INTO v_venue FROM event_venues
            WHERE tenant_id = p_tenant_id AND event_id = p_event_id
            ORDER BY venue_id ASC LIMIT 1;
          IF v_venue IS NOT NULL THEN
            INSERT INTO lost_and_found_items (
              tenant_id, event_id, venue_id, item_type, item_description, reporter_contact, status
            ) VALUES (
              p_tenant_id, p_event_id, v_venue, 'LOST_REPORT',
              left(p_lost_description, 240), 'WhatsApp self-service', 'OPEN'
            ) RETURNING id INTO v_lost_id;
          END IF;
        END IF;

        INSERT INTO whatsapp_inbound_messages (
          tenant_id, event_id, from_phone_blind_index, provider_message_id,
          inbound_text, intent, matched_delegate_id, reply_body, whatsapp_credits_used
        ) VALUES (
          p_tenant_id, p_event_id, p_from_blind_index, COALESCE(p_provider_message_id, ''),
          left(p_inbound_text, 1000), p_intent, p_matched_delegate_id,
          left(p_reply_body, 2000), v_charged
        );

        RETURN jsonb_build_object(
          'creditsCharged', v_charged,
          'creditsRemaining', v_remaining,
          'lostItemId', v_lost_id
        );
      END;
      $$;
    `);

    // Wave 2 SECURITY DEFINER helpers for UNAUTHENTICATED token-scoped access
    // (driver GPS pings, volunteer self-service). Owner = superuser so they
    // bypass RLS; each enforces scoping via its opaque token + explicit params
    // and never trusts ambient session context — mirrors the WhatsApp helpers.
    await adminClient.query(`
      CREATE OR REPLACE FUNCTION record_transport_ping(
        p_token text, p_lat double precision, p_lng double precision, p_speed double precision
      ) RETURNS jsonb
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
      DECLARE
        v_sched record;
      BEGIN
        IF p_token IS NULL OR length(p_token) < 16 THEN
          RETURN jsonb_build_object('accepted', false);
        END IF;
        SELECT ts.id, ts.tenant_id, ts.event_id, ts.route_title, dv.name AS dest_name
        INTO v_sched
        FROM transport_schedules ts
        JOIN venues dv ON dv.id = ts.destination_venue_id
        WHERE ts.driver_ping_token = p_token
        LIMIT 1;
        IF v_sched.id IS NULL THEN
          RETURN jsonb_build_object('accepted', false);
        END IF;

        INSERT INTO transport_location_pings (
          tenant_id, event_id, schedule_id, latitude, longitude, speed_kph
        ) VALUES (v_sched.tenant_id, v_sched.event_id, v_sched.id, p_lat, p_lng, p_speed);

        UPDATE transport_schedules
          SET last_latitude = p_lat, last_longitude = p_lng,
              last_speed_kph = p_speed, last_ping_at = now()
          WHERE id = v_sched.id;

        RETURN jsonb_build_object(
          'accepted', true,
          'routeTitle', v_sched.route_title,
          'destinationVenue', v_sched.dest_name
        );
      END;
      $$;

      CREATE OR REPLACE FUNCTION volunteer_self_dashboard(p_token text)
      RETURNS jsonb
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
      DECLARE
        v_vol record;
        v_deployments jsonb;
        v_points integer;
      BEGIN
        IF p_token IS NULL OR length(p_token) < 16 THEN RETURN NULL; END IF;
        SELECT id, tenant_id, full_name, verification_status, safeguarding_status
        INTO v_vol FROM standing_volunteers WHERE self_service_token = p_token LIMIT 1;
        IF v_vol.id IS NULL THEN RETURN NULL; END IF;

        SELECT COALESCE(SUM(recognition_points), 0) INTO v_points
        FROM volunteer_deployments WHERE tenant_id = v_vol.tenant_id AND volunteer_id = v_vol.id;

        SELECT COALESCE(jsonb_agg(dep ORDER BY dep->>'eventName'), '[]'::jsonb) INTO v_deployments
        FROM (
          SELECT jsonb_build_object(
            'deploymentId', d.id,
            'eventId', d.event_id,
            'eventName', e.name,
            'departmentCode', d.department_code,
            'teamName', d.team_name,
            'roleTitle', d.role_title,
            'isTeamLeader', d.is_team_leader,
            'recognitionPoints', d.recognition_points,
            'shifts', (
              SELECT COALESCE(jsonb_agg(jsonb_build_object(
                'shiftId', s.id,
                'shiftTitle', s.shift_title,
                'shiftDate', s.shift_date::text,
                'startsAtIso', to_char(s.starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
                'attendanceStatus', dsa.attendance_status) ORDER BY s.starts_at), '[]'::jsonb)
              FROM duty_shift_assignments dsa
              JOIN duty_shifts s ON s.id = dsa.shift_id
              WHERE dsa.deployment_id = d.id
            )
          ) AS dep
          FROM volunteer_deployments d
          JOIN events e ON e.id = d.event_id
          WHERE d.tenant_id = v_vol.tenant_id AND d.volunteer_id = v_vol.id
        ) sub;

        RETURN jsonb_build_object(
          'volunteerId', v_vol.id,
          'fullName', v_vol.full_name,
          'verificationStatus', v_vol.verification_status,
          'safeguardingStatus', v_vol.safeguarding_status,
          'totalRecognitionPoints', v_points,
          'deployments', v_deployments
        );
      END;
      $$;

      CREATE OR REPLACE FUNCTION volunteer_self_record_availability(
        p_token text, p_event_id uuid, p_from timestamptz, p_to timestamptz, p_note text
      ) RETURNS jsonb
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
      DECLARE
        v_vol record;
        v_id uuid;
      BEGIN
        IF p_token IS NULL OR length(p_token) < 16 THEN
          RETURN jsonb_build_object('recorded', false);
        END IF;
        SELECT id, tenant_id INTO v_vol FROM standing_volunteers WHERE self_service_token = p_token LIMIT 1;
        IF v_vol.id IS NULL THEN RETURN jsonb_build_object('recorded', false); END IF;
        IF NOT EXISTS (
          SELECT 1 FROM volunteer_deployments d
          WHERE d.tenant_id = v_vol.tenant_id AND d.volunteer_id = v_vol.id AND d.event_id = p_event_id
        ) THEN
          RETURN jsonb_build_object('recorded', false, 'reason', 'NOT_DEPLOYED');
        END IF;
        IF p_to <= p_from THEN
          RETURN jsonb_build_object('recorded', false, 'reason', 'BAD_WINDOW');
        END IF;
        INSERT INTO volunteer_availability (
          tenant_id, event_id, volunteer_id, unavailable_from, unavailable_to, note
        ) VALUES (v_vol.tenant_id, p_event_id, v_vol.id, p_from, p_to, p_note)
        RETURNING id INTO v_id;
        RETURN jsonb_build_object('recorded', true, 'availabilityId', v_id);
      END;
      $$;

      CREATE OR REPLACE FUNCTION volunteer_self_request_swap(
        p_token text, p_shift_id uuid, p_reason text
      ) RETURNS jsonb
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
      DECLARE
        v_vol record;
        v_dep uuid;
        v_event uuid;
        v_req uuid;
      BEGIN
        IF p_token IS NULL OR length(p_token) < 16 THEN
          RETURN jsonb_build_object('created', false);
        END IF;
        SELECT id, tenant_id INTO v_vol FROM standing_volunteers WHERE self_service_token = p_token LIMIT 1;
        IF v_vol.id IS NULL THEN RETURN jsonb_build_object('created', false); END IF;
        SELECT d.id, s.event_id INTO v_dep, v_event
        FROM duty_shift_assignments dsa
        JOIN volunteer_deployments d ON d.id = dsa.deployment_id
        JOIN duty_shifts s ON s.id = dsa.shift_id
        WHERE dsa.shift_id = p_shift_id
          AND d.volunteer_id = v_vol.id
          AND d.tenant_id = v_vol.tenant_id
        LIMIT 1;
        IF v_dep IS NULL THEN
          RETURN jsonb_build_object('created', false, 'reason', 'NOT_ASSIGNED');
        END IF;
        IF EXISTS (
          SELECT 1 FROM shift_swap_requests
          WHERE shift_id = p_shift_id AND requesting_deployment_id = v_dep AND status = 'OPEN'
        ) THEN
          RETURN jsonb_build_object('created', false, 'reason', 'ALREADY_OPEN');
        END IF;
        INSERT INTO shift_swap_requests (
          tenant_id, event_id, shift_id, requesting_deployment_id, status, reason
        ) VALUES (v_vol.tenant_id, v_event, p_shift_id, v_dep, 'OPEN', p_reason)
        RETURNING id INTO v_req;
        RETURN jsonb_build_object('created', true, 'requestId', v_req);
      END;
      $$;
    `);

    // Enable and FORCE Row Level Security across ALL tables
    const allTables = [
      'organisations',
      'users',
      'user_department_memberships',
      'refresh_tokens',
      'consumed_step_up_tokens',
      'standing_departments',
      'venues',
      'hostel_rooms',
      'sop_procedures',
      'events',
      'event_venues',
      'event_sessions',
      'delegates',
      'badges',
      'protocol_confidential_notes',
      'attendance_checkins',
      'standing_volunteers',
      'volunteer_deployments',
      'duty_shifts',
      'duty_shift_assignments',
      'accommodation_requests',
      'transport_schedules',
      'transport_manifest_passengers',
      'department_status_reports',
      'incidents',
      'security_confidential_notes',
      'medical_dispatch_tickets',
      'medical_confidential_cases',
      'lost_and_found_items',
      'facility_issues',
      'emergency_broadcast_logs',
      'welfare_inventory_items',
      'welfare_department_allocations',
      'welfare_distributions',
      'welfare_confidential_requests',
      'budget_lines',
      'expenditure_records',
      'offline_sync_receipts',
      'audit_events',
      'whatsapp_inbound_messages',
      'minor_guardianships',
      'minor_presence_events',
      'event_vendors',
      'vendor_commission_records',
      'transport_location_pings',
      'volunteer_availability',
      'shift_swap_requests'
    ];

    for (const tbl of allTables) {
      await adminClient.query(`ALTER TABLE ${tbl} ENABLE ROW LEVEL SECURITY;`);
      await adminClient.query(`ALTER TABLE ${tbl} FORCE ROW LEVEL SECURITY;`);
    }

    // 1. organisations policy
    await adminClient.query(`
      DROP POLICY IF EXISTS rls_organisations ON organisations;
      CREATE POLICY rls_organisations ON organisations
        USING (
          (app_current_mode() IN ('WORKSPACE', 'AUTH_SYSTEM') AND id = app_current_tenant_id())
        )
        WITH CHECK (
          (app_current_mode() IN ('WORKSPACE', 'AUTH_SYSTEM') AND id = app_current_tenant_id())
        );
    `);

    // 2. Auth tables (WORKSPACE + AUTH_SYSTEM within tenant)
    for (const authTbl of [
      'users',
      'user_department_memberships',
      'refresh_tokens',
      'consumed_step_up_tokens',
      'standing_departments'
    ]) {
      await adminClient.query(`
        DROP POLICY IF EXISTS rls_${authTbl} ON ${authTbl};
        CREATE POLICY rls_${authTbl} ON ${authTbl}
          USING (
            app_current_mode() IN ('WORKSPACE', 'AUTH_SYSTEM')
            AND tenant_id = app_current_tenant_id()
          )
          WITH CHECK (
            app_current_mode() IN ('WORKSPACE', 'AUTH_SYSTEM')
            AND tenant_id = app_current_tenant_id()
          );
      `);
    }

    // 3. Standard Workspace Operational Tables (strict tenant isolation)
    const standardWorkspaceTables = [
      'venues',
      'hostel_rooms',
      'sop_procedures',
      'events',
      'event_venues',
      'event_sessions',
      'attendance_checkins',
      'standing_volunteers',
      'volunteer_deployments',
      'duty_shifts',
      'duty_shift_assignments',
      'transport_schedules',
      'transport_manifest_passengers',
      'department_status_reports',
      'incidents',
      'medical_dispatch_tickets',
      'lost_and_found_items',
      'facility_issues',
      'emergency_broadcast_logs',
      'welfare_inventory_items',
      'welfare_department_allocations',
      'welfare_distributions',
      'budget_lines',
      'expenditure_records',
      'offline_sync_receipts',
      'minor_guardianships',
      'minor_presence_events',
      'event_vendors',
      'vendor_commission_records',
      'transport_location_pings',
      'volunteer_availability',
      'shift_swap_requests'
    ];

    for (const tbl of standardWorkspaceTables) {
      await adminClient.query(`
        DROP POLICY IF EXISTS rls_${tbl} ON ${tbl};
        CREATE POLICY rls_${tbl} ON ${tbl}
          USING (
            app_current_mode() = 'WORKSPACE'
            AND tenant_id = app_current_tenant_id()
          )
          WITH CHECK (
            app_current_mode() = 'WORKSPACE'
            AND tenant_id = app_current_tenant_id()
          );
      `);
    }

    // 4. Portal-participating tables (delegates, badges, accommodation_requests)
    for (const portalTbl of ['delegates', 'badges', 'accommodation_requests']) {
      await adminClient.query(`
        DROP POLICY IF EXISTS rls_${portalTbl}_workspace ON ${portalTbl};
        CREATE POLICY rls_${portalTbl}_workspace ON ${portalTbl}
          USING (
            app_current_mode() = 'WORKSPACE'
            AND tenant_id = app_current_tenant_id()
          )
          WITH CHECK (
            app_current_mode() = 'WORKSPACE'
            AND tenant_id = app_current_tenant_id()
          );

        DROP POLICY IF EXISTS rls_${portalTbl}_public_portal ON ${portalTbl};
        CREATE POLICY rls_${portalTbl}_public_portal ON ${portalTbl}
          FOR INSERT
          WITH CHECK (
            app_current_mode() = 'PUBLIC_PORTAL'
            AND tenant_id = app_current_tenant_id()
            AND event_id = app_current_portal_event_id()
          );
      `);
    }

    // 5. audit_events: WORKSPACE + AUTH_SYSTEM can SELECT/INSERT; PUBLIC_PORTAL can blind-INSERT only
    await adminClient.query(`
      DROP POLICY IF EXISTS rls_audit_events_read ON audit_events;
      CREATE POLICY rls_audit_events_read ON audit_events
        FOR SELECT
        USING (
          app_current_mode() IN ('WORKSPACE', 'AUTH_SYSTEM')
          AND tenant_id = app_current_tenant_id()
        );

      DROP POLICY IF EXISTS rls_audit_events_insert ON audit_events;
      CREATE POLICY rls_audit_events_insert ON audit_events
        FOR INSERT
        WITH CHECK (
          app_current_mode() IN ('WORKSPACE', 'AUTH_SYSTEM', 'PUBLIC_PORTAL')
          AND tenant_id = app_current_tenant_id()
        );
    `);

    // 5b. whatsapp_inbound_messages: WORKSPACE may SELECT within its tenant (for
    // the Command Centre inbound log). Writes happen ONLY via SECURITY DEFINER
    // routing functions (owner bypasses RLS), so no INSERT policy is granted to
    // the app role — a direct insert by convocation_app is denied by default.
    await adminClient.query(`
      DROP POLICY IF EXISTS rls_whatsapp_inbound_read ON whatsapp_inbound_messages;
      CREATE POLICY rls_whatsapp_inbound_read ON whatsapp_inbound_messages
        FOR SELECT
        USING (
          app_current_mode() = 'WORKSPACE'
          AND tenant_id = app_current_tenant_id()
        );
    `);

    // 6. STRICT DEPARTMENT-CONFIDENTIAL RLS TABLES (Principle #2 & #4)
    const confidentialDeptTables: Array<{ table: string; dept: string }> = [
      { table: 'medical_confidential_cases', dept: 'MEDICAL' },
      { table: 'welfare_confidential_requests', dept: 'WELFARE' },
      { table: 'protocol_confidential_notes', dept: 'PROTOCOL' },
      { table: 'security_confidential_notes', dept: 'SECURITY' }
    ];

    for (const item of confidentialDeptTables) {
      await adminClient.query(`
        DROP POLICY IF EXISTS rls_${item.table}_dept ON ${item.table};
        CREATE POLICY rls_${item.table}_dept ON ${item.table}
          USING (
            app_current_mode() = 'WORKSPACE'
            AND tenant_id = app_current_tenant_id()
            AND app_has_department('${item.dept}')
          )
          WITH CHECK (
            app_current_mode() = 'WORKSPACE'
            AND tenant_id = app_current_tenant_id()
            AND app_has_department('${item.dept}')
          );
      `);
    }

    // Privilege Grants & WORM Revocations for convocation_app
    await adminClient.query(`
      GRANT USAGE ON SCHEMA public TO convocation_app;
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO convocation_app;
      REVOKE UPDATE, DELETE ON TABLE audit_events FROM convocation_app;
      REVOKE UPDATE, DELETE ON TABLE offline_sync_receipts FROM convocation_app;
      GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO convocation_app;
    `);

    await adminClient.query('COMMIT');
  } catch (err) {
    await adminClient.query('ROLLBACK');
    throw err;
  }
}
