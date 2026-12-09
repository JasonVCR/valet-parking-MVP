/**
 * Core server-side implementation for commercial inquiry validation,
 * idempotency payload hashing, HMAC client fingerprinting, and persistent rate limiting.
 *
 * Kept separate from the `"use server"` entrypoint so:
 * 1. Client-invocable Server Actions only accept `params` (never test/dependency overrides).
 * 2. Privileged `createSupabaseServiceClient()` is isolated to server execution only.
 */

import { z } from "zod";
import { createHash, createHmac, randomUUID } from "crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

const UUID_OR_DEMO_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isValidId = (val: string) =>
  UUID_OR_DEMO_RE.test(val) || /^demo-[a-z0-9-]+$/i.test(val);

const IDEMPOTENCY_TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;

export const commercialInquirySchema = z
  .object({
    facility_id: z.string().refine(isValidId, { message: "Identificador de instalación no válido" }),
    service_id: z.string().refine(isValidId, { message: "Identificador de servicio no válido" }).optional().nullable(),
    airport_id: z.string().refine(isValidId, { message: "Identificador de aeropuerto no válido" }).optional().nullable(),
    entry_at: z.string().datetime({ message: "Fecha de entrada no válida" }),
    exit_at: z.string().datetime({ message: "Fecha de salida no válida" }),
    contact_name: z.string().trim().min(2).max(100).optional().nullable(),
    contact_email: z.string().trim().email().max(254).optional().nullable(),
    contact_phone: z.string().trim().min(5).max(30).optional().nullable(),
    notes: z.string().trim().max(1000).optional().nullable(),
    idempotency_token: z
      .string()
      .trim()
      .regex(IDEMPOTENCY_TOKEN_RE, { message: "Token de idempotencia no válido" })
      .optional(),
  })
  .refine(
    (data) => {
      const hasEmail = Boolean(data.contact_email && data.contact_email.trim().length > 0);
      const hasPhone = Boolean(data.contact_phone && data.contact_phone.trim().length > 0);
      return hasEmail || hasPhone;
    },
    { message: "Debe proporcionar al menos un email o teléfono de contacto" }
  )
  .refine(
    (data) => {
      const entry = Date.parse(data.entry_at);
      const exit = Date.parse(data.exit_at);
      if (Number.isNaN(entry) || Number.isNaN(exit)) return false;
      const diffSec = (exit - entry) / 1000;
      return diffSec >= 1800 && diffSec <= 90 * 86400;
    },
    { message: "El intervalo de fechas debe tener entre 30 minutos y 90 días" }
  );

export type CommercialInquiryInput = z.infer<typeof commercialInquirySchema>;

export interface CommercialInquiryResponse {
  success: boolean;
  inquiryId?: string;
  error?: string;
  code?: string;
  isDemo?: boolean;
}

export interface RateLimitConfig {
  maxRequests: number;
  windowSeconds: number;
  scope: string;
}

export const COMMERCIAL_INQUIRY_RATE_LIMIT: RateLimitConfig = {
  scope: "commercial_inquiry",
  maxRequests: 5,
  windowSeconds: 300,
};

export interface CommercialInquiryDependencies {
  serviceClient?: SupabaseClient;
  clientIp?: string | null;
  hmacSecret?: string | null;
  headersGetter?: () => Promise<{ get(name: string): string | null }>;
}

function isSupabaseConfigured(): boolean {
  return Boolean(process.env.NEXT_PUBLIC_SUPABASE_URL);
}

/**
 * Computes deterministic SHA-256 hash of the canonical inquiry payload
 * so reusing an idempotency token with altered payload fields is rejected.
 */
export function computeInquiryRequestHash(data: CommercialInquiryInput): string {
  const canonical = JSON.stringify({
    facility_id: data.facility_id,
    service_id: data.service_id ?? null,
    airport_id: data.airport_id ?? null,
    entry_at: new Date(data.entry_at).toISOString(),
    exit_at: new Date(data.exit_at).toISOString(),
    contact_name: data.contact_name?.trim() || null,
    contact_email: data.contact_email?.trim().toLowerCase() || null,
    contact_phone: data.contact_phone?.trim() || null,
    notes: data.notes?.trim() || null,
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Computes HMAC-SHA256 client fingerprint without storing raw IP addresses.
 */
export function computeClientFingerprint(clientIp: string, secret: string): string {
  return createHmac("sha256", secret).update(clientIp.trim(), "utf8").digest("hex");
}

/**
 * Extracts client IP ONLY from a trusted proxy-controlled header.
 * Never trusts spoofable generic client headers unless explicitly configured by deployment.
 */
export async function resolveTrustedClientIp(
  headersGetter?: () => Promise<{ get(name: string): string | null }>
): Promise<string | null> {
  try {
    const hdrs = headersGetter
      ? await headersGetter()
      : await (await import("next/headers")).headers();

    const explicitHeader = process.env.TRUSTED_CLIENT_IP_HEADER?.trim().toLowerCase();
    if (explicitHeader) {
      const val = hdrs.get(explicitHeader);
      if (val && val.trim().length > 0) {
        const parts = val.split(",").map((s) => s.trim()).filter(Boolean);
        return parts[parts.length - 1] ?? null;
      }
      return null;
    }

    // Platform-specific trusted headers when running on known managed edge proxies
    if (process.env.VERCEL === "1") {
      const vercelIp = hdrs.get("x-vercel-forwarded-for");
      if (vercelIp) return vercelIp.split(",")[0].trim() || null;
    }

    if (process.env.CLOUDFLARE === "1") {
      const cfIp = hdrs.get("cf-connecting-ip");
      if (cfIp) return cfIp.trim() || null;
    }

    return null;
  } catch {
    return null;
  }
}

export async function executeCommercialInquiry(
  params: CommercialInquiryInput,
  deps: CommercialInquiryDependencies = {}
): Promise<CommercialInquiryResponse> {
  const validation = commercialInquirySchema.safeParse(params);
  if (!validation.success) {
    const issue = validation.error.issues[0];
    return {
      success: false,
      error: issue ? issue.message : "Datos de consulta comercial no válidos",
      code: "VALIDATION_ERROR",
    };
  }

  const data = validation.data;
  const idempotencyToken = data.idempotency_token ?? randomUUID();
  const requestHash = computeInquiryRequestHash(data);

  // Explicit demo branch: ONLY allowed for demo-* facilities when live Supabase is NOT configured
  if (data.facility_id.startsWith("demo-") && !isSupabaseConfigured() && !deps.serviceClient) {
    const demoInquiryId = `demo-inq-${createHash("sha256")
      .update(`${idempotencyToken}:${requestHash}`)
      .digest("hex")
      .slice(0, 12)}`;
    return {
      success: true,
      inquiryId: demoInquiryId,
      isDemo: true,
    };
  }

  // If facility is a real UUID (or Supabase URL is configured), never simulate demo success
  if (!isSupabaseConfigured() && !deps.serviceClient) {
    return {
      success: false,
      error: "Credenciales de servidor (Supabase) no configuradas para persistencia real",
      code: "CREDENTIALS_MISSING",
    };
  }

  if (!deps.serviceClient && !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return {
      success: false,
      error: "Falta SUPABASE_SERVICE_ROLE_KEY en el servidor para ejecutar operaciones privilegiadas",
      code: "SERVICE_ROLE_KEY_MISSING",
    };
  }

  try {
    const supabase =
      deps.serviceClient ??
      (await import("@/lib/supabase/server")).createSupabaseServiceClient();

    // Persistent, atomic rate-limit enforcement via HMAC fingerprint
    const hmacSecret =
      deps.hmacSecret !== undefined
        ? deps.hmacSecret
        : process.env.RATE_LIMIT_HMAC_SECRET ?? null;
    const clientIp =
      deps.clientIp !== undefined
        ? deps.clientIp
        : await resolveTrustedClientIp(deps.headersGetter);

    if (!hmacSecret || hmacSecret.length < 16 || !clientIp) {
      return {
        success: false,
        error:
          "Protección antiabuso no disponible: falta identidad de origen fiable de proxy o secreto HMAC en servidor",
        code: "RATE_LIMIT_IDENTITY_UNAVAILABLE",
      };
    }

    const fingerprint = computeClientFingerprint(clientIp, hmacSecret);

    const { error: rateError } = await supabase.rpc("check_and_consume_rate_limit", {
      p_scope: COMMERCIAL_INQUIRY_RATE_LIMIT.scope,
      p_client_fingerprint: fingerprint,
      p_max_requests: COMMERCIAL_INQUIRY_RATE_LIMIT.maxRequests,
      p_window_seconds: COMMERCIAL_INQUIRY_RATE_LIMIT.windowSeconds,
      p_idempotency_key: idempotencyToken,
    });

    if (rateError) {
      const isLimitExceeded =
        rateError.code === "P0429" ||
        rateError.code === "P0004" ||
        rateError.message.includes("RATE_LIMIT_EXCEEDED");
      return {
        success: false,
        error: isLimitExceeded
          ? "Has superado el límite temporal de solicitudes comerciales. Inténtalo de nuevo en unos minutos."
          : "Control de frecuencia temporalmente no disponible. Por rigor de seguridad, la solicitud ha sido rechazada.",
        code: isLimitExceeded ? "RATE_LIMIT_EXCEEDED" : "RATE_LIMIT_PROVIDER_ERROR",
      };
    }

    const { data: inquiryId, error } = await supabase.rpc("submit_commercial_inquiry", {
      p_facility_id: data.facility_id,
      p_entry_at: data.entry_at,
      p_exit_at: data.exit_at,
      p_idempotency_key: idempotencyToken,
      p_request_hash: requestHash,
      p_service_id: data.service_id || null,
      p_airport_id: data.airport_id || null,
      p_contact_name: data.contact_name || null,
      p_contact_email: data.contact_email || null,
      p_contact_phone: data.contact_phone || null,
      p_notes: data.notes || null,
    });

    if (error) {
      return {
        success: false,
        error: error.message,
        code: error.code || "DB_ERROR",
      };
    }

    return {
      success: true,
      inquiryId: String(inquiryId),
      isDemo: false,
    };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Error al procesar consulta comercial",
      code: "SERVER_ERROR",
    };
  }
}
