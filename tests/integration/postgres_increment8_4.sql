-- Integration Test Suite for AeroValet PostgreSQL Database (Increment 8.4)
-- Covers Block B.6, Block C, Block D, and Block E requirements:
-- 1. anon / authenticated denied EXECUTE on submit_commercial_inquiry, check_and_consume_rate_limit, ingest_market_candidate
-- 2. anon denied direct INSERT and SELECT on commercial_inquiries
-- 3. service_role can submit valid inquiry returning UUID only
-- 4. Authoritative SQL validation (service mismatch, airport mismatch, inactive facility, invalid interval, length bounds, missing contact)
-- 5. Idempotency: same token+hash -> same UUID; same token+different hash -> error; distinct tokens -> distinct UUIDs
-- 6. Atomic persistent rate limiting (quota exceeded P0429 + idempotent retry bypass)
-- 7. Block C Trust Boundary: ingest_market_candidate clamps verified/approved attempts to pending_review / discovered / unknown / false
-- 8. Block D RLS enforcement: unclassified facilities (modality IS NULL) excluded from anon SELECT

\set ON_ERROR_STOP on

BEGIN;

-- Base fixtures (isolated UUIDs ending in 84xx)
INSERT INTO public.airports (id, iata_code, name, city, country_code, timezone, active)
VALUES
  ('11111111-1111-4111-a111-111111118401', 'MAD', 'Adolfo Suárez Madrid-Barajas', 'Madrid', 'ES', 'Europe/Madrid', true),
  ('11111111-1111-4111-a111-111111118402', 'BCN', 'Barcelona-El Prat', 'Barcelona', 'ES', 'Europe/Madrid', true)
ON CONFLICT (id) DO NOTHING;

INSERT INTO auth.users (id, email, role)
VALUES ('22222222-2222-4222-a222-222222228401', 'op84@aerovalet.test', 'authenticated')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.operators (id, owner_user_id, name, slug, legal_name, country_code, currency, status, platform_fee_bps)
VALUES ('33333333-3333-4333-a333-333333338401', '22222222-2222-4222-a222-222222228401', 'Op 84 SL', 'op-84', 'Op 84 SL', 'ES', 'EUR', 'active', 1500)
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.facilities (id, operator_id, airport_id, name, address, total_capacity, operational_buffer, modality, active)
VALUES
  ('44444444-4444-4444-a444-444444448401', '33333333-3333-4333-a333-333333338401', '11111111-1111-4111-a111-111111118401', 'Facility Active Valet', 'Terminal T1', 50, 5, 'valet', true),
  ('44444444-4444-4444-a444-444444448402', '33333333-3333-4333-a333-333333338401', '11111111-1111-4111-a111-111111118401', 'Facility Inactive', 'Terminal T2', 50, 5, 'shuttle', false),
  ('44444444-4444-4444-a444-444444448403', '33333333-3333-4333-a333-333333338401', '11111111-1111-4111-a111-111111118402', 'Facility BCN', 'BCN T1', 50, 5, 'shuttle', true),
  ('44444444-4444-4444-a444-444444448404', '33333333-3333-4333-a333-333333338401', '11111111-1111-4111-a111-111111118401', 'Valet Sin Clasificar', 'Terminal T4', 50, 5, NULL, true)
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.services (id, facility_id, name, description, price_amount, currency, pricing_unit, active)
VALUES
  ('55555555-5555-4555-a555-555555558401', '44444444-4444-4444-a444-444444448401', 'Servicio Valet 84', 'Valet', 2000, 'EUR', 'per_day', true),
  ('55555555-5555-4555-a555-555555558403', '44444444-4444-4444-a444-444444448403', 'Servicio BCN 84', 'Shuttle', 1500, 'EUR', 'per_day', true)
ON CONFLICT (id) DO NOTHING;

-- ═══════════════════════════════════════════════════════════════════════════════
-- TEST 1: Privilege Lockdown (anon & authenticated strictly blocked)
-- ═══════════════════════════════════════════════════════════════════════════════
DO $$
DECLARE
  v_denied boolean;
BEGIN
  SET LOCAL ROLE anon;

  v_denied := false;
  BEGIN
    PERFORM public.submit_commercial_inquiry(
      '44444444-4444-4444-a444-444444448401',
      '2027-06-10T10:00:00Z',
      '2027-06-12T10:00:00Z',
      'token-anon-denied-123456',
      repeat('a', 64),
      NULL, NULL, 'Anon', 'anon@test.es'
    );
  EXCEPTION WHEN insufficient_privilege THEN
    v_denied := true;
  END;
  IF NOT v_denied THEN RAISE EXCEPTION 'TEST 1a FAILED: anon executed submit_commercial_inquiry'; END IF;

  v_denied := false;
  BEGIN
    INSERT INTO public.commercial_inquiries (facility_id, entry_at, exit_at, idempotency_key)
    VALUES ('44444444-4444-4444-a444-444444448401', '2027-06-10T10:00:00Z', '2027-06-12T10:00:00Z', 'direct-insert-12345678');
  EXCEPTION WHEN insufficient_privilege THEN
    v_denied := true;
  END;
  IF NOT v_denied THEN RAISE EXCEPTION 'TEST 1b FAILED: anon direct INSERT succeeded'; END IF;

  v_denied := false;
  BEGIN
    PERFORM * FROM public.commercial_inquiries;
  EXCEPTION WHEN insufficient_privilege THEN
    v_denied := true;
  END;
  IF NOT v_denied THEN RAISE EXCEPTION 'TEST 1c FAILED: anon SELECT succeeded'; END IF;

  v_denied := false;
  BEGIN
    PERFORM public.check_and_consume_rate_limit('commercial_inquiry', repeat('b', 64), 5, 300, NULL);
  EXCEPTION WHEN insufficient_privilege THEN
    v_denied := true;
  END;
  IF NOT v_denied THEN RAISE EXCEPTION 'TEST 1d FAILED: anon executed rate limit RPC'; END IF;

  RESET ROLE;
  SET LOCAL ROLE authenticated;

  v_denied := false;
  BEGIN
    PERFORM public.submit_commercial_inquiry(
      '44444444-4444-4444-a444-444444448401',
      '2027-06-10T10:00:00Z',
      '2027-06-12T10:00:00Z',
      'token-auth-denied-123456',
      repeat('a', 64),
      NULL, NULL, 'Auth', 'auth@test.es'
    );
  EXCEPTION WHEN insufficient_privilege THEN
    v_denied := true;
  END;
  IF NOT v_denied THEN RAISE EXCEPTION 'TEST 1e FAILED: authenticated executed submit_commercial_inquiry'; END IF;

  v_denied := false;
  BEGIN
    PERFORM public.ingest_market_candidate('{"domain":"evil.es","airport_iata":"MAD","modality":"valet"}'::jsonb);
  EXCEPTION WHEN insufficient_privilege THEN
    v_denied := true;
  END;
  IF NOT v_denied THEN RAISE EXCEPTION 'TEST 1f FAILED: authenticated executed ingest_market_candidate'; END IF;

  RESET ROLE;
  RAISE NOTICE 'TEST 1 PASSED: anon and authenticated strictly denied commercial inquiry & ingestion privileges';
END $$;

-- ═══════════════════════════════════════════════════════════════════════════════
-- TEST 2 & 3: service_role Execution, Authoritative SQL Validation & Idempotency
-- ═══════════════════════════════════════════════════════════════════════════════
DO $$
DECLARE
  v_id1 uuid;
  v_id2 uuid;
  v_id_other uuid;
  v_err_msg text;
BEGIN
  SET LOCAL ROLE service_role;

  -- Valid submission
  v_id1 := public.submit_commercial_inquiry(
    p_facility_id => '44444444-4444-4444-a444-444444448401',
    p_entry_at => '2027-06-10T10:00:00Z',
    p_exit_at => '2027-06-12T10:00:00Z',
    p_idempotency_key => '84-token-valid-retry-0001',
    p_request_hash => repeat('1', 64),
    p_service_id => '55555555-5555-4555-a555-555555558401',
    p_airport_id => '11111111-1111-4111-a111-111111118401',
    p_contact_name => 'Laura Test',
    p_contact_email => 'laura@aerovalet.test'
  );
  IF v_id1 IS NULL THEN RAISE EXCEPTION 'TEST 2 FAILED: expected UUID'; END IF;

  -- Retry same token + same hash -> SAME UUID
  v_id2 := public.submit_commercial_inquiry(
    p_facility_id => '44444444-4444-4444-a444-444444448401',
    p_entry_at => '2027-06-10T10:00:00Z',
    p_exit_at => '2027-06-12T10:00:00Z',
    p_idempotency_key => '84-token-valid-retry-0001',
    p_request_hash => repeat('1', 64),
    p_service_id => '55555555-5555-4555-a555-555555558401',
    p_airport_id => '11111111-1111-4111-a111-111111118401',
    p_contact_name => 'Laura Test',
    p_contact_email => 'laura@aerovalet.test'
  );
  IF v_id1 != v_id2 THEN RAISE EXCEPTION 'TEST 2 FAILED: idempotent retry returned different UUID'; END IF;

  -- Reuse same token with different payload hash -> MUST fail
  v_err_msg := NULL;
  BEGIN
    PERFORM public.submit_commercial_inquiry(
      p_facility_id => '44444444-4444-4444-a444-444444448401',
      p_entry_at => '2027-06-10T10:00:00Z',
      p_exit_at => '2027-06-12T10:00:00Z',
      p_idempotency_key => '84-token-valid-retry-0001',
      p_request_hash => repeat('2', 64),
      p_contact_email => 'other@aerovalet.test'
    );
  EXCEPTION WHEN OTHERS THEN
    v_err_msg := SQLERRM;
  END;
  IF v_err_msg NOT LIKE '%IDEMPOTENCY_CONFLICT%' THEN
    RAISE EXCEPTION 'TEST 2 FAILED: expected IDEMPOTENCY_CONFLICT, got %', coalesce(v_err_msg, 'NULL');
  END IF;

  -- Different token -> different UUID (no anonymous collision)
  v_id_other := public.submit_commercial_inquiry(
    p_facility_id => '44444444-4444-4444-a444-444444448401',
    p_entry_at => '2027-06-10T10:00:00Z',
    p_exit_at => '2027-06-12T10:00:00Z',
    p_idempotency_key => '84-token-valid-retry-0002',
    p_request_hash => repeat('1', 64),
    p_contact_email => 'laura@aerovalet.test'
  );
  IF v_id_other = v_id1 THEN RAISE EXCEPTION 'TEST 2 FAILED: distinct tokens collided'; END IF;

  -- Service not belonging to facility -> rejected
  v_err_msg := NULL;
  BEGIN
    PERFORM public.submit_commercial_inquiry(
      '44444444-4444-4444-a444-444444448401', '2027-06-10T10:00:00Z', '2027-06-12T10:00:00Z',
      '84-token-srv-mismatch-01', repeat('3', 64),
      '55555555-5555-4555-a555-555555558403', NULL, 'A', 'a@b.es'
    );
  EXCEPTION WHEN OTHERS THEN v_err_msg := SQLERRM;
  END;
  IF v_err_msg NOT LIKE '%SERVICE_FACILITY_MISMATCH%' THEN RAISE EXCEPTION 'TEST 3a FAILED: %', v_err_msg; END IF;

  -- Airport mismatch -> rejected
  v_err_msg := NULL;
  BEGIN
    PERFORM public.submit_commercial_inquiry(
      '44444444-4444-4444-a444-444444448401', '2027-06-10T10:00:00Z', '2027-06-12T10:00:00Z',
      '84-token-air-mismatch-01', repeat('3', 64),
      NULL, '11111111-1111-4111-a111-111111118402', 'A', 'a@b.es'
    );
  EXCEPTION WHEN OTHERS THEN v_err_msg := SQLERRM;
  END;
  IF v_err_msg NOT LIKE '%FACILITY_AIRPORT_MISMATCH%' THEN RAISE EXCEPTION 'TEST 3b FAILED: %', v_err_msg; END IF;

  -- Inactive facility -> rejected
  v_err_msg := NULL;
  BEGIN
    PERFORM public.submit_commercial_inquiry(
      '44444444-4444-4444-a444-444444448402', '2027-06-10T10:00:00Z', '2027-06-12T10:00:00Z',
      '84-token-inactive-fac-01', repeat('3', 64),
      NULL, NULL, 'A', 'a@b.es'
    );
  EXCEPTION WHEN OTHERS THEN v_err_msg := SQLERRM;
  END;
  IF v_err_msg NOT LIKE '%FACILITY_NOT_AVAILABLE%' THEN RAISE EXCEPTION 'TEST 3c FAILED: %', v_err_msg; END IF;

  -- Invalid interval -> rejected
  v_err_msg := NULL;
  BEGIN
    PERFORM public.submit_commercial_inquiry(
      '44444444-4444-4444-a444-444444448401', '2027-06-12T10:00:00Z', '2027-06-10T10:00:00Z',
      '84-token-bad-interval-01', repeat('3', 64),
      NULL, NULL, 'A', 'a@b.es'
    );
  EXCEPTION WHEN OTHERS THEN v_err_msg := SQLERRM;
  END;
  IF v_err_msg NOT LIKE '%INVALID_INQUIRY_INTERVAL%' THEN RAISE EXCEPTION 'TEST 3d FAILED: %', v_err_msg; END IF;

  -- Fields too long -> rejected
  v_err_msg := NULL;
  BEGIN
    PERFORM public.submit_commercial_inquiry(
      '44444444-4444-4444-a444-444444448401', '2027-06-10T10:00:00Z', '2027-06-12T10:00:00Z',
      '84-token-long-notes-0001', repeat('3', 64),
      NULL, NULL, 'Juan', 'a@b.es', NULL, repeat('x', 1001)
    );
  EXCEPTION WHEN OTHERS THEN v_err_msg := SQLERRM;
  END;
  IF v_err_msg NOT LIKE '%NOTES_EXCEED_MAX_LENGTH%' THEN RAISE EXCEPTION 'TEST 3e FAILED: %', v_err_msg; END IF;

  -- Missing contact method -> rejected
  v_err_msg := NULL;
  BEGIN
    PERFORM public.submit_commercial_inquiry(
      '44444444-4444-4444-a444-444444448401', '2027-06-10T10:00:00Z', '2027-06-12T10:00:00Z',
      '84-token-no-contact-0001', repeat('3', 64),
      NULL, NULL, 'Sin Contacto', NULL, NULL
    );
  EXCEPTION WHEN OTHERS THEN v_err_msg := SQLERRM;
  END;
  IF v_err_msg NOT LIKE '%CONTACT_METHOD_REQUIRED%' THEN RAISE EXCEPTION 'TEST 3f FAILED: %', v_err_msg; END IF;

  RESET ROLE;
  RAISE NOTICE 'TEST 2 & 3 PASSED: service_role SQL validation & idempotency verified';
END $$;

-- ═══════════════════════════════════════════════════════════════════════════════
-- TEST 4: Persistent Rate Limiting & Idempotent Retry Bypass
-- ═══════════════════════════════════════════════════════════════════════════════
DO $$
DECLARE
  v_fp text := repeat('f', 64);
  v_blocked boolean := false;
BEGIN
  SET LOCAL ROLE service_role;

  PERFORM public.check_and_consume_rate_limit('commercial_inquiry', v_fp, 2, 300, '84-rate-new-000001');
  PERFORM public.check_and_consume_rate_limit('commercial_inquiry', v_fp, 2, 300, '84-rate-new-000002');

  BEGIN
    PERFORM public.check_and_consume_rate_limit('commercial_inquiry', v_fp, 2, 300, '84-rate-new-000003');
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM LIKE '%RATE_LIMIT_EXCEEDED%' THEN v_blocked := true; END IF;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'TEST 4a FAILED: 3rd request exceeded limit=2 and was not blocked'; END IF;

  -- Existing idempotency key from TEST 2 MUST bypass quota consumption
  IF NOT public.check_and_consume_rate_limit('commercial_inquiry', v_fp, 2, 300, '84-token-valid-retry-0001') THEN
    RAISE EXCEPTION 'TEST 4b FAILED: idempotent retry should pass rate limit without extra charge';
  END IF;

  RESET ROLE;
  RAISE NOTICE 'TEST 4 PASSED: atomic rate limit enforcement & idempotent retry bypass verified';
END $$;

-- ═══════════════════════════════════════════════════════════════════════════════
-- TEST 5: Block C Trust Boundary — Ingestion Cannot Self-Promote
-- ═══════════════════════════════════════════════════════════════════════════════
DO $$
DECLARE
  v_cand_id uuid;
  v_cand public.market_candidates%rowtype;
  v_band_status public.tariff_verification_status;
BEGIN
  SET LOCAL ROLE service_role;

  v_cand_id := public.ingest_market_candidate(jsonb_build_object(
    'domain', 'self-promote-attempt.es',
    'company_name', 'Self Promoter Valet',
    'airport_iata', 'MAD',
    'modality', 'valet',
    'source_url', 'https://self-promote-attempt.es/tarifas',
    'discovery_provider', 'OperatorDirectFeedProvider',
    'content_hash', repeat('c', 64),
    'review_status', 'verified',
    'onboarding_stage', 'approved_operator',
    'feature_ev_charging', 'verified',
    'feature_car_wash', 'verified',
    'feature_covered', 'verified',
    'feature_cctv_24h', 'verified',
    'cancellation_verified', true,
    'tariff_bands', jsonb_build_array(
      jsonb_build_object(
        'name', '1 Día',
        'min_duration_hours', 0,
        'max_duration_hours', 24,
        'price_amount', 2500,
        'currency', 'EUR',
        'pricing_unit', 'flat_stay',
        'evidence_snippet', '1 día: 25 EUR',
        'review_status', 'verified'
      )
    )
  ));

  RESET ROLE;

  SELECT * INTO v_cand FROM public.market_candidates WHERE id = v_cand_id;
  IF v_cand.review_status != 'pending_review' THEN
    RAISE EXCEPTION 'TEST 5a FAILED: candidate promoted review_status to %', v_cand.review_status;
  END IF;
  IF v_cand.onboarding_stage != 'discovered' THEN
    RAISE EXCEPTION 'TEST 5b FAILED: candidate promoted onboarding_stage to %', v_cand.onboarding_stage;
  END IF;
  IF v_cand.feature_ev_charging != 'unknown'
     OR v_cand.feature_car_wash != 'unknown'
     OR v_cand.feature_covered != 'unknown'
     OR v_cand.feature_cctv_24h != 'unknown' THEN
    RAISE EXCEPTION 'TEST 5c FAILED: features self-promoted to verified';
  END IF;
  IF v_cand.cancellation_verified IS TRUE THEN
    RAISE EXCEPTION 'TEST 5d FAILED: cancellation_verified self-promoted to true';
  END IF;

  SELECT review_status INTO v_band_status
  FROM public.market_candidate_tariff_bands
  WHERE candidate_id = v_cand_id
  LIMIT 1;
  IF v_band_status != 'pending_review' THEN
    RAISE EXCEPTION 'TEST 5e FAILED: candidate tariff band promoted to %', v_band_status;
  END IF;

  RAISE NOTICE 'TEST 5 PASSED: ingest_market_candidate trust boundary enforced';
END $$;

-- ═══════════════════════════════════════════════════════════════════════════════
-- TEST 6: Block D Public Catalog Excludes Unclassified Modality (NULL)
-- ═══════════════════════════════════════════════════════════════════════════════
DO $$
DECLARE
  v_null_visible integer;
  v_valet_visible integer;
BEGIN
  SET LOCAL ROLE anon;

  SELECT count(*) INTO v_null_visible
  FROM public.facilities
  WHERE id = '44444444-4444-4444-a444-444444448404';

  SELECT count(*) INTO v_valet_visible
  FROM public.facilities
  WHERE id = '44444444-4444-4444-a444-444444448401';

  RESET ROLE;

  IF v_null_visible != 0 THEN
    RAISE EXCEPTION 'TEST 6 FAILED: unclassified facility (modality IS NULL) exposed to anon';
  END IF;
  IF v_valet_visible != 1 THEN
    RAISE EXCEPTION 'TEST 6 FAILED: valid classified facility hidden from anon';
  END IF;

  RAISE NOTICE 'TEST 6 PASSED: unclassified facilities hidden from public catalog';
END $$;

-- ═══════════════════════════════════════════════════════════════════════════════
-- TEST 7: anon Operator Column Restriction (platform_fee_bps & owner_user_id denied)
-- ═══════════════════════════════════════════════════════════════════════════════
DO $$
DECLARE
  v_denied boolean;
  v_op_name text;
BEGIN
  SET LOCAL ROLE anon;

  -- Public catalog columns MUST be readable
  SELECT name INTO v_op_name
  FROM public.operators
  WHERE id = '33333333-3333-4333-a333-333333338401';

  IF v_op_name != 'Op 84 SL' THEN
    RAISE EXCEPTION 'TEST 7a FAILED: expected anon to read public operator name, got %', v_op_name;
  END IF;

  -- platform_fee_bps MUST be denied to anon
  v_denied := false;
  BEGIN
    PERFORM platform_fee_bps FROM public.operators;
  EXCEPTION WHEN insufficient_privilege THEN
    v_denied := true;
  END;
  IF NOT v_denied THEN
    RAISE EXCEPTION 'TEST 7b FAILED: anon was allowed to SELECT platform_fee_bps';
  END IF;

  -- owner_user_id MUST be denied to anon
  v_denied := false;
  BEGIN
    PERFORM owner_user_id FROM public.operators;
  EXCEPTION WHEN insufficient_privilege THEN
    v_denied := true;
  END;
  IF NOT v_denied THEN
    RAISE EXCEPTION 'TEST 7c FAILED: anon was allowed to SELECT owner_user_id';
  END IF;

  RESET ROLE;
  RAISE NOTICE 'TEST 7 PASSED: anon strictly denied platform_fee_bps and owner_user_id on operators';
END $$;

ROLLBACK;
