/**
 * Block B.6 Mandatory Application Security Tests: Commercial Inquiries Hardening.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  executeCommercialInquiry,
  computeClientFingerprint,
  resolveTrustedClientIp,
} from "@/server/commercialInquiriesCore";
import type { SupabaseClient } from "@supabase/supabase-js";

const VALID_FACILITY_UUID = "44444444-4444-4444-a444-444444444444";
const VALID_SERVICE_UUID = "55555555-5555-4555-a555-555555555555";
const VALID_AIRPORT_UUID = "a0000000-0000-4000-a000-000000000001";
const ENTRY_AT = "2027-06-10T10:00:00Z";
const EXIT_AT = "2027-06-12T10:00:00Z";

describe("Block B — Commercial Inquiries Application Security", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.RATE_LIMIT_HMAC_SECRET;
    delete process.env.TRUSTED_CLIENT_IP_HEADER;
    delete process.env.VERCEL;
    delete process.env.CLOUDFLARE;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("never simulates demo success for a real UUID facility when credentials are missing", async () => {
    const res = await executeCommercialInquiry({
      facility_id: VALID_FACILITY_UUID,
      service_id: VALID_SERVICE_UUID,
      airport_id: VALID_AIRPORT_UUID,
      entry_at: ENTRY_AT,
      exit_at: EXIT_AT,
      contact_email: "lead@example.com",
      idempotency_token: "token_real_uuid_1234567890",
    });

    expect(res.success).toBe(false);
    expect(res.code).toBe("CREDENTIALS_MISSING");
  });

  it("fails explicitly when Supabase URL is configured without SUPABASE_SERVICE_ROLE_KEY", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    const res = await executeCommercialInquiry({
      facility_id: VALID_FACILITY_UUID,
      entry_at: ENTRY_AT,
      exit_at: EXIT_AT,
      contact_email: "lead@example.com",
      idempotency_token: "token_no_service_key_123456",
    });

    expect(res.success).toBe(false);
    expect(res.code).toBe("SERVICE_ROLE_KEY_MISSING");
  });

  it("fails closed when trusted client IP or HMAC secret is unavailable", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "dummy-service-key";

    const mockSupabase = {
      rpc: async () => ({ data: null, error: null }),
    } as unknown as SupabaseClient;

    const res = await executeCommercialInquiry(
      {
        facility_id: VALID_FACILITY_UUID,
        entry_at: ENTRY_AT,
        exit_at: EXIT_AT,
        contact_email: "lead@example.com",
        idempotency_token: "token_no_rate_identity_1234",
      },
      {
        serviceClient: mockSupabase,
        clientIp: null,
        hmacSecret: null,
      }
    );

    expect(res.success).toBe(false);
    expect(res.code).toBe("RATE_LIMIT_IDENTITY_UNAVAILABLE");
  });

  it("ignores spoofable x-forwarded-for unless TRUSTED_CLIENT_IP_HEADER is configured", async () => {
    const spoofedHeaders = async () => ({
      get: (name: string) => (name === "x-forwarded-for" ? "1.2.3.4" : null),
    });

    expect(await resolveTrustedClientIp(spoofedHeaders)).toBeNull();

    process.env.TRUSTED_CLIENT_IP_HEADER = "x-vercel-forwarded-for";
    const trustedHeaders = async () => ({
      get: (name: string) =>
        name === "x-vercel-forwarded-for" ? "203.0.113.55" : "1.2.3.4",
    });
    expect(await resolveTrustedClientIp(trustedHeaders)).toBe("203.0.113.55");
  });

  it("rejects missing contact method, invalid duration, and oversized contact fields", async () => {
    const noContact = await executeCommercialInquiry({
      facility_id: "demo-fac-valet-01",
      entry_at: ENTRY_AT,
      exit_at: EXIT_AT,
    });
    expect(noContact.success).toBe(false);
    expect(noContact.code).toBe("VALIDATION_ERROR");

    const shortDuration = await executeCommercialInquiry({
      facility_id: "demo-fac-valet-01",
      entry_at: "2027-06-10T10:00:00Z",
      exit_at: "2027-06-10T10:10:00Z",
      contact_email: "a@b.com",
    });
    expect(shortDuration.success).toBe(false);
    expect(shortDuration.code).toBe("VALIDATION_ERROR");

    const longNotes = await executeCommercialInquiry({
      facility_id: "demo-fac-valet-01",
      entry_at: ENTRY_AT,
      exit_at: EXIT_AT,
      contact_email: "a@b.com",
      notes: "x".repeat(1001),
    });
    expect(longNotes.success).toBe(false);
    expect(longNotes.code).toBe("VALIDATION_ERROR");
  });

  it("enforces rate limit exceeded (P0429) and fails closed on rate-limit provider errors", async () => {
    const calls: string[] = [];

    const rateLimitedSupabase = {
      rpc: async (fnName: string) => {
        calls.push(fnName);
        if (fnName === "check_and_consume_rate_limit") {
          return { data: null, error: { code: "P0429", message: "RATE_LIMIT_EXCEEDED" } };
        }
        return { data: "99999999-9999-4999-a999-999999999999", error: null };
      },
    } as unknown as SupabaseClient;

    const limitedRes = await executeCommercialInquiry(
      {
        facility_id: VALID_FACILITY_UUID,
        entry_at: ENTRY_AT,
        exit_at: EXIT_AT,
        contact_phone: "+34600112233",
        idempotency_token: "token_rate_limited_12345678",
      },
      {
        serviceClient: rateLimitedSupabase,
        clientIp: "198.51.100.10",
        hmacSecret: "super-secret-hmac-key-for-tests-123",
      }
    );

    expect(limitedRes.success).toBe(false);
    expect(limitedRes.code).toBe("RATE_LIMIT_EXCEEDED");
    expect(calls).toEqual(["check_and_consume_rate_limit"]);

    const brokenProviderSupabase = {
      rpc: async (fnName: string) => {
        calls.push(fnName);
        return { data: null, error: { code: "57014", message: "DB connection timeout" } };
      },
    } as unknown as SupabaseClient;

    const providerErrRes = await executeCommercialInquiry(
      {
        facility_id: VALID_FACILITY_UUID,
        entry_at: ENTRY_AT,
        exit_at: EXIT_AT,
        contact_phone: "+34600112233",
        idempotency_token: "token_provider_err_12345678",
      },
      {
        serviceClient: brokenProviderSupabase,
        clientIp: "198.51.100.10",
        hmacSecret: "super-secret-hmac-key-for-tests-123",
      }
    );

    expect(providerErrRes.success).toBe(false);
    expect(providerErrRes.code).toBe("RATE_LIMIT_PROVIDER_ERROR");
  });

  it("sends HMAC fingerprint (never raw IP), request_hash, and returns only inquiry UUID", async () => {
    const rpcPayloads: Array<{ fn: string; args: Record<string, unknown> }> = [];
    const expectedUuid = "77777777-7777-4777-a777-777777777777";
    const secret = "hmac-test-secret-minimum-16-chars";
    const clientIp = "198.51.100.77";

    const mockSupabase = {
      rpc: async (fn: string, args: Record<string, unknown>) => {
        rpcPayloads.push({ fn, args });
        if (fn === "check_and_consume_rate_limit") return { data: true, error: null };
        return { data: expectedUuid, error: null };
      },
    } as unknown as SupabaseClient;

    const res = await executeCommercialInquiry(
      {
        facility_id: VALID_FACILITY_UUID,
        service_id: VALID_SERVICE_UUID,
        airport_id: VALID_AIRPORT_UUID,
        entry_at: ENTRY_AT,
        exit_at: EXIT_AT,
        contact_name: "Ana",
        contact_email: "ana@example.com",
        idempotency_token: "token_valid_submission_1234",
      },
      {
        serviceClient: mockSupabase,
        clientIp,
        hmacSecret: secret,
      }
    );

    expect(res).toEqual({
      success: true,
      inquiryId: expectedUuid,
      isDemo: false,
    });
    expect(Object.keys(res)).not.toContain("contact_email");

    expect(rpcPayloads).toHaveLength(2);
    expect(rpcPayloads[0].fn).toBe("check_and_consume_rate_limit");
    expect(rpcPayloads[0].args.p_client_fingerprint).toBe(
      computeClientFingerprint(clientIp, secret)
    );
    expect(String(rpcPayloads[0].args.p_client_fingerprint)).not.toContain(clientIp);
    expect(rpcPayloads[1].fn).toBe("submit_commercial_inquiry");
    expect(rpcPayloads[1].args.p_request_hash).toMatch(/^[a-f0-9]{64}$/);
  });
});
