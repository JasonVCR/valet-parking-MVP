-- AeroValet & Parking Hub — Increment 8.4: Production Readiness, Security Hardening & Data Integrity
-- Incremental, idempotent migration applied on top of 20261126000200_increment_8_3_critical_fixes.sql

-- ═══════════════════════════════════════════════════════════════════════════════
-- PART 1 (BLOCK B): Commercial Inquiries Strict Privilege Model, Idempotency & Rate Limiting
-- ═══════════════════════════════════════════════════════════════════════════════

-- 1.1 Remove all direct table privileges & public insert policies from anon/authenticated
DROP POLICY IF EXISTS "Allow anonymous and authenticated insert of commercial inquiries" ON public.commercial_inquiries;
DROP POLICY IF EXISTS "Allow select commercial inquiry by idempotency key" ON public.commercial_inquiries;

REVOKE ALL ON TABLE public.commercial_inquiries FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.commercial_inquiries TO service_role;

-- 1.2 Add request_hash column to detect idempotency_key reuse with mismatched payload
ALTER TABLE public.commercial_inquiries
  ADD COLUMN IF NOT EXISTS request_hash char(64);

-- 1.3 Persistent, atomic rate limiting table (service_role only, HMAC fingerprints only)
CREATE TABLE IF NOT EXISTS public.api_rate_limits (
  scope text NOT NULL,
  client_fingerprint char(64) NOT NULL,
  window_start timestamptz NOT NULL,
  request_count integer NOT NULL DEFAULT 1 check (request_count > 0),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (scope, client_fingerprint, window_start)
);

CREATE INDEX IF NOT EXISTS api_rate_limits_expires_idx
  ON public.api_rate_limits(expires_at);

ALTER TABLE public.api_rate_limits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.api_rate_limits FROM anon, authenticated;
GRANT ALL ON TABLE public.api_rate_limits TO service_role;

-- 1.4 Atomic Rate Limit RPC (service_role only)
CREATE OR REPLACE FUNCTION public.check_and_consume_rate_limit(
  p_scope text,
  p_client_fingerprint text,
  p_max_requests integer,
  p_window_seconds integer,
  p_idempotency_key text DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_window_start timestamptz;
  v_count integer;
BEGIN
  IF current_user NOT IN ('postgres', 'service_role', 'supabase_admin')
     AND coalesce(current_setting('request.jwt.claim.role', true), '') != 'service_role' THEN
    RAISE EXCEPTION 'UNAUTHORIZED_RATE_LIMIT_CALL: Only service_role can invoke rate limit check'
      USING errcode = '42501';
  END IF;

  IF p_scope IS NULL OR length(trim(p_scope)) = 0 THEN
    RAISE EXCEPTION 'RATE_LIMIT_SCOPE_REQUIRED' USING errcode = '22023';
  END IF;

  IF p_client_fingerprint IS NULL OR p_client_fingerprint !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'INVALID_CLIENT_FINGERPRINT' USING errcode = '22023';
  END IF;

  IF p_max_requests IS NULL OR p_max_requests < 1 OR p_window_seconds IS NULL OR p_window_seconds < 1 THEN
    RAISE EXCEPTION 'INVALID_RATE_LIMIT_CONFIG' USING errcode = '22023';
  END IF;

  -- Idempotent retry bypass: if this idempotency_key already exists, do not consume extra quota
  IF p_idempotency_key IS NOT NULL AND length(trim(p_idempotency_key)) >= 16 THEN
    IF EXISTS (
      SELECT 1 FROM public.commercial_inquiries
      WHERE idempotency_key = trim(p_idempotency_key)
    ) THEN
      RETURN true;
    END IF;
  END IF;

  -- Bounded retention cleanup
  DELETE FROM public.api_rate_limits
  WHERE expires_at < v_now;

  v_window_start := to_timestamp(
    floor(extract(epoch FROM v_now) / p_window_seconds) * p_window_seconds
  );

  INSERT INTO public.api_rate_limits (
    scope,
    client_fingerprint,
    window_start,
    request_count,
    expires_at
  ) VALUES (
    trim(p_scope),
    p_client_fingerprint,
    v_window_start,
    1,
    v_window_start + make_interval(secs => p_window_seconds)
  )
  ON CONFLICT (scope, client_fingerprint, window_start) DO UPDATE
    SET request_count = public.api_rate_limits.request_count + 1
  RETURNING request_count INTO v_count;

  IF v_count > p_max_requests THEN
    RAISE EXCEPTION 'RATE_LIMIT_EXCEEDED: Too many requests in window'
      USING errcode = 'P0429';
  END IF;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.check_and_consume_rate_limit(text, text, integer, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_and_consume_rate_limit(text, text, integer, integer, text) TO service_role;

-- 1.5 Hardened submit_commercial_inquiry RPC (service_role ONLY + authoritative SQL validation)
DROP FUNCTION IF EXISTS public.submit_commercial_inquiry(uuid, timestamptz, timestamptz, text, uuid, uuid, text, text, text, text);
DROP FUNCTION IF EXISTS public.submit_commercial_inquiry(uuid, timestamptz, timestamptz, text, text, uuid, uuid, text, text, text, text);

CREATE OR REPLACE FUNCTION public.submit_commercial_inquiry(
  p_facility_id uuid,
  p_entry_at timestamptz,
  p_exit_at timestamptz,
  p_idempotency_key text,
  p_request_hash text,
  p_service_id uuid DEFAULT NULL,
  p_airport_id uuid DEFAULT NULL,
  p_contact_name text DEFAULT NULL,
  p_contact_email text DEFAULT NULL,
  p_contact_phone text DEFAULT NULL,
  p_notes text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_facility public.facilities%rowtype;
  v_operator public.operators%rowtype;
  v_service public.services%rowtype;
  v_duration_seconds numeric;
  v_clean_name text;
  v_clean_email text;
  v_clean_phone text;
  v_clean_notes text;
  v_clean_key text;
  v_clean_hash text;
  v_existing_id uuid;
  v_existing_hash text;
  v_inquiry_id uuid;
BEGIN
  -- 1. Strict role boundary: service_role ONLY
  IF current_user NOT IN ('postgres', 'service_role', 'supabase_admin')
     AND coalesce(current_setting('request.jwt.claim.role', true), '') != 'service_role' THEN
    RAISE EXCEPTION 'UNAUTHORIZED_INQUIRY_SUBMISSION: Only service_role can submit commercial inquiries'
      USING errcode = '42501';
  END IF;

  -- 2. Facility & Operator authoritative check
  IF p_facility_id IS NULL THEN
    RAISE EXCEPTION 'FACILITY_ID_REQUIRED' USING errcode = '22023';
  END IF;

  SELECT f.* INTO v_facility
  FROM public.facilities f
  WHERE f.id = p_facility_id AND f.active = true;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'FACILITY_NOT_AVAILABLE' USING errcode = 'P0002';
  END IF;

  SELECT o.* INTO v_operator
  FROM public.operators o
  WHERE o.id = v_facility.operator_id AND o.status = 'active';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'OPERATOR_NOT_ACTIVE' USING errcode = 'P0002';
  END IF;

  -- 3. Airport consistency check
  IF p_airport_id IS NOT NULL AND p_airport_id != v_facility.airport_id THEN
    RAISE EXCEPTION 'FACILITY_AIRPORT_MISMATCH: Airport % does not match facility %', p_airport_id, p_facility_id
      USING errcode = '22023';
  END IF;

  -- 4. Service ownership & active check
  IF p_service_id IS NOT NULL THEN
    SELECT s.* INTO v_service
    FROM public.services s
    WHERE s.id = p_service_id AND s.active = true;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'SERVICE_NOT_AVAILABLE' USING errcode = 'P0002';
    END IF;

    IF v_service.facility_id != p_facility_id THEN
      RAISE EXCEPTION 'SERVICE_FACILITY_MISMATCH: Service % does not belong to facility %', p_service_id, p_facility_id
        USING errcode = '22023';
    END IF;
  END IF;

  -- 5. Temporal & duration bounds
  IF p_entry_at IS NULL OR p_exit_at IS NULL OR p_entry_at >= p_exit_at THEN
    RAISE EXCEPTION 'INVALID_INQUIRY_INTERVAL' USING errcode = '22007';
  END IF;

  v_duration_seconds := extract(epoch FROM (p_exit_at - p_entry_at));
  IF v_duration_seconds < 1800 THEN
    RAISE EXCEPTION 'DURATION_TOO_SHORT' USING errcode = '22023';
  END IF;

  IF v_duration_seconds > (90 * 86400) THEN
    RAISE EXCEPTION 'DURATION_EXCEEDS_LIMIT' USING errcode = '22023';
  END IF;

  -- 6. Contact & length bounds
  v_clean_name := nullif(trim(p_contact_name), '');
  v_clean_email := nullif(lower(trim(p_contact_email)), '');
  v_clean_phone := nullif(trim(p_contact_phone), '');
  v_clean_notes := nullif(trim(p_notes), '');

  IF v_clean_name IS NOT NULL AND (length(v_clean_name) < 2 OR length(v_clean_name) > 100) THEN
    RAISE EXCEPTION 'INVALID_CONTACT_NAME_LENGTH' USING errcode = '22023';
  END IF;

  IF v_clean_email IS NOT NULL AND (length(v_clean_email) > 254 OR v_clean_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$') THEN
    RAISE EXCEPTION 'INVALID_CONTACT_EMAIL' USING errcode = '22023';
  END IF;

  IF v_clean_phone IS NOT NULL AND (length(v_clean_phone) < 5 OR length(v_clean_phone) > 30) THEN
    RAISE EXCEPTION 'INVALID_CONTACT_PHONE_LENGTH' USING errcode = '22023';
  END IF;

  IF v_clean_notes IS NOT NULL AND length(v_clean_notes) > 1000 THEN
    RAISE EXCEPTION 'NOTES_EXCEED_MAX_LENGTH' USING errcode = '22023';
  END IF;

  IF v_clean_email IS NULL AND v_clean_phone IS NULL THEN
    RAISE EXCEPTION 'CONTACT_METHOD_REQUIRED: At least email or phone is required'
      USING errcode = '22023';
  END IF;

  -- 7. Idempotency key & request hash validation
  v_clean_key := trim(coalesce(p_idempotency_key, ''));
  IF v_clean_key !~ '^[A-Za-z0-9_-]{16,128}$' THEN
    RAISE EXCEPTION 'INVALID_IDEMPOTENCY_KEY' USING errcode = '22023';
  END IF;

  v_clean_hash := lower(trim(coalesce(p_request_hash, '')));
  IF v_clean_hash !~ '^[a-f0-9]{64}$' THEN
    RAISE EXCEPTION 'INVALID_REQUEST_HASH' USING errcode = '22023';
  END IF;

  -- 8. Atomic Idempotent Insert with Payload Conflict Detection
  INSERT INTO public.commercial_inquiries (
    facility_id,
    service_id,
    airport_id,
    entry_at,
    exit_at,
    contact_name,
    contact_email,
    contact_phone,
    notes,
    idempotency_key,
    request_hash
  ) VALUES (
    p_facility_id,
    p_service_id,
    coalesce(p_airport_id, v_facility.airport_id),
    p_entry_at,
    p_exit_at,
    v_clean_name,
    v_clean_email,
    v_clean_phone,
    v_clean_notes,
    v_clean_key,
    v_clean_hash
  )
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING id INTO v_inquiry_id;

  IF v_inquiry_id IS NOT NULL THEN
    RETURN v_inquiry_id;
  END IF;

  -- Conflict occurred: verify same payload hash
  SELECT id, request_hash INTO v_existing_id, v_existing_hash
  FROM public.commercial_inquiries
  WHERE idempotency_key = v_clean_key;

  IF v_existing_hash IS DISTINCT FROM v_clean_hash THEN
    RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: Idempotency key reused with a different payload'
      USING errcode = '23505';
  END IF;

  RETURN v_existing_id;
END;
$$;

REVOKE ALL ON FUNCTION public.submit_commercial_inquiry(uuid, timestamptz, timestamptz, text, text, uuid, uuid, text, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_commercial_inquiry(uuid, timestamptz, timestamptz, text, text, uuid, uuid, text, text, text, text) TO service_role;

-- ═══════════════════════════════════════════════════════════════════════════════
-- PART 2 (BLOCK C): Candidate Integrity Trust Boundary (No Self-Promotion via Payload)
-- ═══════════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.ingest_market_candidate(
  p_payload jsonb
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_candidate_id uuid;
  v_band jsonb;
  v_domain text;
  v_airport_iata text;
  v_modality text;
  v_requested_status text;
  v_enforced_status public.tariff_verification_status;
  v_ev_status public.feature_verification_status;
  v_wash_status public.feature_verification_status;
  v_cov_status public.feature_verification_status;
  v_cctv_status public.feature_verification_status;
BEGIN
  IF current_user NOT IN ('postgres', 'service_role', 'supabase_admin')
     AND coalesce(current_setting('request.jwt.claim.role', true), '') != 'service_role' THEN
    RAISE EXCEPTION 'UNAUTHORIZED_INGESTION: Only service_role can ingest market candidates'
      USING errcode = '42501';
  END IF;

  IF p_payload IS NULL THEN
    RAISE EXCEPTION 'PAYLOAD_REQUIRED' USING errcode = '22023';
  END IF;

  v_domain := lower(trim(p_payload->>'domain'));
  v_airport_iata := upper(trim(p_payload->>'airport_iata'));
  v_modality := lower(trim(p_payload->>'modality'));

  IF v_domain IS NULL OR length(v_domain) = 0 THEN
    RAISE EXCEPTION 'DOMAIN_REQUIRED' USING errcode = '22023';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.airports WHERE iata_code = v_airport_iata) THEN
    RAISE EXCEPTION 'AIRPORT_NOT_FOUND: %', v_airport_iata USING errcode = '22023';
  END IF;

  -- TRUST BOUNDARY ENFORCEMENT:
  -- Ingestion payloads can NEVER promote a candidate to 'verified' or 'approved_operator'.
  -- Only 'pending_review' or 'flagged_ambiguous' are permitted from ingestion.
  v_requested_status := lower(trim(coalesce(p_payload->>'review_status', 'pending_review')));
  IF v_requested_status = 'flagged_ambiguous' THEN
    v_enforced_status := 'flagged_ambiguous';
  ELSE
    v_enforced_status := 'pending_review';
  END IF;

  -- Feature flags can NEVER be auto-verified by JSON ingestion payload alone.
  -- Preserve 'not_available' or 'unknown', downgrade any 'verified' attempt to 'unknown' (evidence is preserved in feature_evidence).
  v_ev_status := CASE WHEN lower(coalesce(p_payload->>'feature_ev_charging', '')) = 'not_available' THEN 'not_available'::public.feature_verification_status ELSE 'unknown'::public.feature_verification_status END;
  v_wash_status := CASE WHEN lower(coalesce(p_payload->>'feature_car_wash', '')) = 'not_available' THEN 'not_available'::public.feature_verification_status ELSE 'unknown'::public.feature_verification_status END;
  v_cov_status := CASE WHEN lower(coalesce(p_payload->>'feature_covered', '')) = 'not_available' THEN 'not_available'::public.feature_verification_status ELSE 'unknown'::public.feature_verification_status END;
  v_cctv_status := CASE WHEN lower(coalesce(p_payload->>'feature_cctv_24h', '')) = 'not_available' THEN 'not_available'::public.feature_verification_status ELSE 'unknown'::public.feature_verification_status END;

  INSERT INTO public.market_candidates (
    domain,
    company_name,
    legal_name,
    airport_iata,
    modality,
    source_url,
    address,
    latitude,
    longitude,
    discovery_provider,
    evidence_snippet,
    content_hash,
    review_status,
    onboarding_stage,
    review_notes,
    feature_ev_charging,
    feature_car_wash,
    feature_covered,
    feature_cctv_24h,
    feature_evidence,
    cancellation_free_window_hours,
    cancellation_late_fee_bps,
    cancellation_verified,
    cancellation_evidence,
    last_reviewed_at,
    updated_at
  ) VALUES (
    v_domain,
    trim(p_payload->>'company_name'),
    nullif(trim(p_payload->>'legal_name'), ''),
    v_airport_iata,
    v_modality,
    trim(p_payload->>'source_url'),
    nullif(trim(p_payload->>'address'), ''),
    (p_payload->>'latitude')::numeric,
    (p_payload->>'longitude')::numeric,
    coalesce(nullif(trim(p_payload->>'discovery_provider'), ''), 'unknown'),
    nullif(trim(p_payload->>'evidence_snippet'), ''),
    nullif(trim(p_payload->>'content_hash'), ''),
    v_enforced_status,
    'discovered', -- Always 'discovered' on ingestion; never 'approved_operator'
    nullif(trim(p_payload->>'review_notes'), ''),
    v_ev_status,
    v_wash_status,
    v_cov_status,
    v_cctv_status,
    coalesce(p_payload->'feature_evidence', '{}'::jsonb),
    (p_payload->>'cancellation_free_window_hours')::integer,
    (p_payload->>'cancellation_late_fee_bps')::integer,
    false, -- Never mark cancellation verified from ingestion boolean alone
    nullif(trim(p_payload->>'cancellation_evidence'), ''),
    clock_timestamp(),
    clock_timestamp()
  )
  ON CONFLICT (domain, airport_iata, modality) DO UPDATE SET
    company_name = EXCLUDED.company_name,
    legal_name = coalesce(EXCLUDED.legal_name, public.market_candidates.legal_name),
    source_url = EXCLUDED.source_url,
    address = coalesce(EXCLUDED.address, public.market_candidates.address),
    latitude = coalesce(EXCLUDED.latitude, public.market_candidates.latitude),
    longitude = coalesce(EXCLUDED.longitude, public.market_candidates.longitude),
    discovery_provider = EXCLUDED.discovery_provider,
    evidence_snippet = EXCLUDED.evidence_snippet,
    content_hash = EXCLUDED.content_hash,
    review_status = v_enforced_status,
    review_notes = EXCLUDED.review_notes,
    feature_ev_charging = v_ev_status,
    feature_car_wash = v_wash_status,
    feature_covered = v_cov_status,
    feature_cctv_24h = v_cctv_status,
    feature_evidence = EXCLUDED.feature_evidence,
    cancellation_free_window_hours = EXCLUDED.cancellation_free_window_hours,
    cancellation_late_fee_bps = EXCLUDED.cancellation_late_fee_bps,
    cancellation_verified = false,
    cancellation_evidence = EXCLUDED.cancellation_evidence,
    last_reviewed_at = clock_timestamp(),
    updated_at = clock_timestamp()
  RETURNING id INTO v_candidate_id;

  -- Replace candidate tariff bands transactionally, always enforcing v_enforced_status (never 'verified')
  DELETE FROM public.market_candidate_tariff_bands
  WHERE candidate_id = v_candidate_id;

  IF p_payload->'tariff_bands' IS NOT NULL AND jsonb_typeof(p_payload->'tariff_bands') = 'array' THEN
    FOR v_band IN SELECT * FROM jsonb_array_elements(p_payload->'tariff_bands')
    LOOP
      INSERT INTO public.market_candidate_tariff_bands (
        candidate_id,
        name,
        min_duration_hours,
        max_duration_hours,
        price_amount,
        currency,
        pricing_unit,
        evidence_snippet,
        review_status
      ) VALUES (
        v_candidate_id,
        trim(v_band->>'name'),
        (v_band->>'min_duration_hours')::integer,
        (v_band->>'max_duration_hours')::integer,
        (v_band->>'price_amount')::bigint,
        coalesce(nullif(trim(v_band->>'currency'), ''), 'EUR'),
        coalesce((v_band->>'pricing_unit')::public.tariff_band_pricing_unit, 'flat_stay'),
        trim(v_band->>'evidence_snippet'),
        v_enforced_status
      );
    END LOOP;
  END IF;

  RETURN v_candidate_id;
END;
$$;

REVOKE ALL ON FUNCTION public.ingest_market_candidate(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ingest_market_candidate(jsonb) TO service_role;

-- ═══════════════════════════════════════════════════════════════════════════════
-- PART 3 (BLOCK D): Structured Modality Index & Public Catalog RLS Enforcement
-- ═══════════════════════════════════════════════════════════════════════════════

CREATE INDEX IF NOT EXISTS facilities_airport_active_modality_idx
  ON public.facilities(airport_id, active, modality)
  WHERE active = true AND modality IS NOT NULL;

-- Grant anon read access only to public catalog columns of active operators (never owner_user_id or platform_fee_bps)
REVOKE SELECT ON TABLE public.operators FROM anon;
GRANT SELECT (id, name, slug, legal_name, country_code, currency, status)
  ON TABLE public.operators TO anon;

-- Exclude unclassified facilities (modality IS NULL) from public catalog reads
-- while allowing authenticated operator owners to inspect their own facilities during onboarding.
DROP POLICY IF EXISTS facilities_read_active_or_owned ON public.facilities;
DROP POLICY IF EXISTS facilities_read_active_anon ON public.facilities;
DROP POLICY IF EXISTS facilities_read_active_or_owned_auth ON public.facilities;

CREATE POLICY facilities_read_active_anon ON public.facilities
  FOR SELECT TO anon USING (
    active = true
    AND modality IN ('valet', 'shuttle')
    AND EXISTS (
      SELECT 1 FROM public.operators o
      WHERE o.id = operator_id AND o.status = 'active'
    )
  );

CREATE POLICY facilities_read_active_or_owned_auth ON public.facilities
  FOR SELECT TO authenticated USING (
    (
      active = true
      AND modality IN ('valet', 'shuttle')
      AND EXISTS (
        SELECT 1 FROM public.operators o
        WHERE o.id = operator_id AND o.status = 'active'
      )
    )
    OR EXISTS (
      SELECT 1 FROM public.operators o
      WHERE o.id = operator_id AND o.owner_user_id = auth.uid()
    )
  );
