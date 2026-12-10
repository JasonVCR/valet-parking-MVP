/**
 * Market Discovery, Provider Architecture, and Verifiable Tariff Normalization Engine.
 *
 * Implements an isolated, polite, SSRF-hardened, and verifiable acquisition pipeline
 * for airport parking operators across target airports (MAD, BCN, AGP, ALC, VLC).
 *
 * Security & Integrity Guarantees (Increment 8.4):
 * 1. Strict SSRF URL validation: HTTP/HTTPS only, no embedded credentials, authorized ports
 *    only (80/443), comprehensive IPv4/IPv6/IPv4-mapped IPv6 & alternative IP blocking.
 * 2. DNS resolution & DNS rebinding protection: resolves A/AAAA records before connecting,
 *    rejects if ANY resolved IP is non-public, and pins the TCP/TLS socket to the validated
 *    IP (preserving Host header & TLS SNI) so the hostname is never re-resolved.
 * 3. Controlled redirects (max 5 hops): re-validates URL, protocol (no HTTPS->HTTP downgrade),
 *    loops, and DNS/IPs on every hop for both operator pages and robots.txt.
 * 4. Bounded streaming downloads: configurable max bytes (2 MiB pages, >= 500 KiB robots.txt),
 *    strict Content-Type validation, timeouts, and deterministic resource cleanup.
 * 5. RFC 9309 robots.txt compliance: 24h cache, 5xx/network errors fail closed (disallow),
 *    401/403/429 conservative disallow, 404/410 allow, longest-prefix Allow/Disallow + Crawl-delay.
 * 6. Zero invented/hardcoded prices & individual evidence for features.
 */

import { createHash } from "crypto";
import { lookup as dnsLookup } from "dns/promises";
import * as http from "http";
import * as https from "https";
import { isIP } from "net";
import { z } from "zod";
import type {
  TariffSourceType,
  TariffAcquisitionMode,
  TariffVerificationStatus,
  TariffBandPricingUnit,
  FeatureVerificationStatus,
} from "@/types/domain";

// ─── Target Airports ──────────────────────────────────────────────────────────

export interface TargetAirport {
  iataCode: string;
  name: string;
  city: string;
  countryCode: string;
}

export const TARGET_AIRPORTS: TargetAirport[] = [
  { iataCode: "MAD", name: "Adolfo Suárez Madrid-Barajas", city: "Madrid", countryCode: "ES" },
  { iataCode: "BCN", name: "Josep Tarradellas Barcelona-El Prat", city: "Barcelona", countryCode: "ES" },
  { iataCode: "AGP", name: "Málaga-Costa del Sol", city: "Málaga", countryCode: "ES" },
  { iataCode: "ALC", name: "Alicante-Elche Miguel Hernández", city: "Alicante", countryCode: "ES" },
  { iataCode: "VLC", name: "Valencia-Manises", city: "Valencia", countryCode: "ES" },
];

export function computeContentHash(content: string): string {
  return createHash("sha256").update(content.trim(), "utf8").digest("hex");
}

// ─── SSRF IP & URL Hardening ──────────────────────────────────────────────────

const FORBIDDEN_CRAWL_PATH_PREFIXES = [
  "/admin",
  "/wp-admin",
  "/checkout",
  "/cart",
  "/payment",
  "/pago",
  "/login",
  "/signin",
  "/account",
  "/mi-cuenta",
  "/private",
  "/internal",
  "/api/",
];

const FORBIDDEN_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
]);

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const oct = parseInt(part, 10);
    if (oct < 0 || oct > 255) return null;
    num = (num << 8) | oct;
  }
  return num >>> 0;
}

export function isPublicGlobalIpv4(ip: string): boolean {
  const num = ipv4ToInt(ip);
  if (num === null) return false;

  const inRange = (cidrBase: string, prefixLen: number): boolean => {
    const base = ipv4ToInt(cidrBase)!;
    const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
    return (num & mask) === (base & mask);
  };

  if (inRange("0.0.0.0", 8)) return false;       // Current network
  if (inRange("10.0.0.0", 8)) return false;      // Private
  if (inRange("100.64.0.0", 10)) return false;   // CGNAT / Shared address space
  if (inRange("127.0.0.0", 8)) return false;     // Loopback
  if (inRange("169.254.0.0", 16)) return false;  // Link-local & Cloud Metadata (169.254.169.254)
  if (inRange("172.16.0.0", 12)) return false;   // Private
  if (inRange("192.0.0.0", 24)) return false;    // IETF Protocol Assignments
  if (inRange("192.0.2.0", 24)) return false;    // TEST-NET-1
  if (inRange("192.88.99.0", 24)) return false;  // 6to4 Relay Anycast
  if (inRange("192.168.0.0", 16)) return false;  // Private
  if (inRange("198.18.0.0", 15)) return false;   // Benchmarking
  if (inRange("198.51.100.0", 24)) return false; // TEST-NET-2
  if (inRange("203.0.113.0", 24)) return false;  // TEST-NET-3
  if (inRange("224.0.0.0", 4)) return false;     // Multicast
  if (inRange("240.0.0.0", 4)) return false;     // Reserved / Broadcast

  return true;
}

function expandIpv6(ip: string): number[] | null {
  const clean = ip.toLowerCase().split("%")[0]; // Strip zone index if any
  const halves = clean.split("::");
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes(".")) {
        // Embedded IPv4 at end (e.g., ::ffff:127.0.0.1)
        if (i !== tokens.length - 1) return null;
        const v4 = ipv4ToInt(tok);
        if (v4 === null) return null;
        groups.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        groups.push(parseInt(tok, 16));
      }
    }
    return groups;
  };

  const left = parseSide(halves[0]);
  if (!left) return null;

  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }

  const right = parseSide(halves[1]);
  if (!right) return null;

  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;

  return [...left, ...Array(missing).fill(0), ...right];
}

export function isPublicGlobalIpv6(ip: string): boolean {
  const groups = expandIpv6(ip);
  if (!groups || groups.length !== 8) return false;

  // Explicit defense-in-depth exclusions for unspecified, loopback, mapped/compatible/NAT64, ULA, link-local, multicast
  if (groups.every((g) => g === 0)) return false; // ::/128
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return false; // ::1/128
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) return false; // ::ffff:0:0/96 IPv4-mapped
  if (groups.slice(0, 6).every((g) => g === 0)) return false; // ::/96 IPv4-compatible
  if (groups[0] === 0x0064 && (groups[1] === 0xff9b)) return false; // 64:ff9b::/96 & 64:ff9b:1::/48 NAT64
  if (groups[0] === 0x0100 && groups.slice(1, 4).every((g) => g === 0)) return false; // 100::/64 Discard-Only
  if ((groups[0] & 0xfe00) === 0xfc00) return false; // fc00::/7 ULA
  if ((groups[0] & 0xffc0) === 0xfe80) return false; // fe80::/10 Link-Local
  if ((groups[0] & 0xffc0) === 0xfec0) return false; // fec0::/10 Site-Local deprecated
  if ((groups[0] & 0xff00) === 0xff00) return false; // ff00::/8 Multicast

  // Positive allowlist: IANA Global Unicast Address space ONLY (2000::/3 -> 0x2000..0x3fff)
  // Rejects unassigned/reserved space such as 4000::/3, 6000::/3, 8000::/3, etc.
  if ((groups[0] & 0xe000) !== 0x2000) {
    return false;
  }

  // Explicit exclusions for non-global, transition, benchmarking, and documentation ranges inside 2000::/3:
  // - 2001::/23 (0x2001:0000..0x2001:01ff): IETF Protocol Assignments, Teredo (2001::/32),
  //   Benchmarking (2001:2::/48), AMT (2001:3::/32), AS112-v6 (2001:4:112::/48), ORCHID/v2 (2001:10::/28, 2001:20::/28)
  if (groups[0] === 0x2001 && (groups[1] & 0xfe00) === 0x0000) return false;
  // - 2001:db8::/32 Documentation (RFC 3849)
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return false;
  // - 2002::/16 6to4 Transition (RFC 3056 — embeds arbitrary IPv4 addresses)
  if (groups[0] === 0x2002) return false;
  // - 3fff::/20 Documentation (RFC 9637)
  if (groups[0] === 0x3fff && (groups[1] & 0xf000) === 0x0000) return false;

  return true;
}

export function isPublicGlobalIp(ip: string): boolean {
  const clean = ip.trim().replace(/^\[|\]$/g, "");
  const version = isIP(clean);
  if (version === 4) return isPublicGlobalIpv4(clean);
  if (version === 6) return isPublicGlobalIpv6(clean);
  return false;
}

export function extractNormalizedDomain(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return "";
  try {
    const withProtocol = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const parsed = new URL(withProtocol);
    return parsed.hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
  } catch {
    return trimmed
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/^www\./, "")
      .split("/")[0]
      .split(":")[0]
      .replace(/\.$/, "");
  }
}

export interface UrlValidationOptions {
  allowPrivatePaths?: boolean;
}

export function validateOfficialUrl(
  rawUrl: string,
  options: UrlValidationOptions = {}
): { valid: boolean; url?: URL; reason?: string } {
  try {
    const parsed = new URL(rawUrl.trim());

    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return { valid: false, reason: `Esquema no permitido: ${parsed.protocol}` };
    }

    if (parsed.username !== "" || parsed.password !== "") {
      return { valid: false, reason: "URL con credenciales embebidas prohibida" };
    }

    if (parsed.port !== "") {
      const portNum = parseInt(parsed.port, 10);
      const allowedPort = parsed.protocol === "https:" ? 443 : 80;
      if (isNaN(portNum) || portNum !== allowedPort) {
        return { valid: false, reason: `Puerto no autorizado: ${parsed.port}` };
      }
    }

    const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
    const bareHost = hostname.replace(/^\[|\]$/g, "");

    if (!bareHost) {
      return { valid: false, reason: "Hostname vacío" };
    }

    if (
      FORBIDDEN_HOSTNAMES.has(bareHost) ||
      bareHost.endsWith(".localhost") ||
      bareHost.endsWith(".local") ||
      bareHost.endsWith(".internal")
    ) {
      return { valid: false, reason: `Host privado o reservado prohibido: ${bareHost}` };
    }

    // Check if hostname is an IP literal (IPv4, IPv6, or WHATWG-normalized integer/octal/hex IP)
    if (isIP(bareHost) !== 0) {
      if (!isPublicGlobalIp(bareHost)) {
        return { valid: false, reason: `Dirección IP no pública prohibida: ${bareHost}` };
      }
    } else if (!bareHost.includes(".")) {
      // Single-label hostnames (e.g. http://redis or http://2130706433)
      return { valid: false, reason: `Dominio inválido o sin TLD: ${bareHost}` };
    } else if (/^\d+$/.test(bareHost) || /^0x[0-9a-f]+$/i.test(bareHost)) {
      return { valid: false, reason: `Representación numérica de IP prohibida: ${bareHost}` };
    }

    if (!options.allowPrivatePaths) {
      const lowerPath = parsed.pathname.toLowerCase();
      for (const forbidden of FORBIDDEN_CRAWL_PATH_PREFIXES) {
        if (lowerPath === forbidden || lowerPath.startsWith(forbidden.endsWith("/") ? forbidden : `${forbidden}/`)) {
          return { valid: false, reason: `Ruta privada/administrativa/checkout excluida: ${parsed.pathname}` };
        }
      }
    }

    return { valid: true, url: parsed };
  } catch {
    return { valid: false, reason: `URL malformada: ${rawUrl}` };
  }
}

// ─── Discovered Candidates & Normalization Contracts ─────────────────────────

export interface DiscoveredOperatorCandidate {
  domain: string;
  officialUrl: string;
  companyName: string;
  legalName?: string;
  airportIata: string;
  modality: "valet" | "shuttle";
  address: string;
  latitude?: number;
  longitude?: number;
  phone?: string;
  email?: string;
  hasPublishedTariff: boolean;
  tariffSummary?: string;
  evidenceSnippet?: string;
  rawHtmlContent?: string;
  directTariffBands?: NormalizedTariffBandInput[];
}

export interface NormalizedTariffBandInput {
  name: string;
  minDurationHours: number;
  maxDurationHours: number;
  priceAmount: number; // integer minor units (euro cents)
  currency: string;
  pricingUnit: TariffBandPricingUnit;
  evidenceSnippet: string;
  vehicleCategory?: "standard" | "suv" | "van" | "motorcycle" | null;
}

export interface IngestedTariffSource {
  id: string;
  operatorId: string;
  serviceId?: string | null;
  sourceName: string;
  sourceUrl: string;
  sourceType: TariffSourceType;
  acquisitionMode: TariffAcquisitionMode;
  contentHash: string; // 64 hex characters
  retrievedAt: string;
  validFrom?: string | null;
  validUntil?: string | null;
  verificationStatus: TariffVerificationStatus;
  provenanceNotes?: string;
  rawPayload: Record<string, unknown>;
}

export interface IngestedFacilityRecord {
  id: string;
  domain: string;
  operatorName: string;
  operatorSlug: string;
  legalName?: string;
  airportIata: string;
  facilityName: string;
  address: string;
  latitude?: number | null;
  longitude?: number | null;
  modality: "valet" | "shuttle";
  discoveryProvider: string;
  tariffSource: IngestedTariffSource;
  tariffBands: NormalizedTariffBandInput[];
  features: {
    evCharging: FeatureVerificationStatus;
    carWash: FeatureVerificationStatus;
    covered: FeatureVerificationStatus;
    cctv24h: FeatureVerificationStatus;
  };
  featureEvidence: Record<string, string>;
  cancellationPolicy: {
    freeCancellationWindowHours: number;
    lateCancellationFeeBps: number;
    isVerified: boolean;
    evidence?: string;
  };
  verificationStatus: TariffVerificationStatus;
  reviewNotes?: string;
}

// ─── Politeness & RFC 9309 Robots.txt Parser ──────────────────────────────────

export interface RobotsValidationResult {
  allowed: boolean;
  reason?: string;
  crawlDelayMs?: number;
}

export const ROBOTS_MAX_BYTES = 500 * 1024; // >= 500 KiB per RFC 9309
export const PAGE_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB max per page
export const ROBOTS_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24h max ordinary TTL
export const MAX_REDIRECT_HOPS = 5;

export function validateRobotsRules(
  robotsTxtContent: string,
  targetPath: string,
  userAgent = "AeroValetBot"
): RobotsValidationResult {
  // RFC 9309: Limit parsing to at least 500 KiB
  const boundedText =
    Buffer.byteLength(robotsTxtContent, "utf8") > ROBOTS_MAX_BYTES
      ? Buffer.from(robotsTxtContent, "utf8").subarray(0, ROBOTS_MAX_BYTES).toString("utf8")
      : robotsTxtContent;

  const lines = boundedText.split(/\r?\n/);
  const normalizedPath = targetPath.startsWith("/") ? targetPath : `/${targetPath}`;
  const targetToken = userAgent.split("/")[0].trim().toLowerCase();

  type GroupPhase = "none" | "header" | "rules";
  let phase: GroupPhase = "none";
  let currentAgents: string[] = [];

  let hasSpecificGroup = false;
  const specificRules: Array<{ type: "allow" | "disallow"; path: string }> = [];
  let specificCrawlDelay: number | undefined;

  let hasWildcardGroup = false;
  const wildcardRules: Array<{ type: "allow" | "disallow"; path: string }> = [];
  let wildcardCrawlDelay: number | undefined;

  const matchesSpecificAgent = (agents: string[]): boolean =>
    agents.some((agent) => {
      if (!agent || agent === "*") return false;
      const agentProduct = agent.split("/")[0].trim();
      return agentProduct === targetToken;
    });

  const matchesWildcardAgent = (agents: string[]): boolean =>
    agents.some((agent) => agent === "*");

  for (const rawLine of lines) {
    const commentIdx = rawLine.indexOf("#");
    const line = (commentIdx >= 0 ? rawLine.slice(0, commentIdx) : rawLine).trim();
    if (line.length === 0) continue;

    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim().toLowerCase();
    const value = line.slice(colonIdx + 1).trim();

    if (key === "user-agent") {
      const agent = value.toLowerCase();
      if (phase === "header") {
        // RFC 9309 Section 2.1: consecutive User-agent lines share the same rule group
        currentAgents.push(agent);
      } else {
        // First group or transition after rules of a previous group -> start new group
        phase = "header";
        currentAgents = [agent];
      }
      // Recognize matching specific/wildcard groups even if they contain no directive lines
      if (matchesSpecificAgent([agent])) {
        hasSpecificGroup = true;
      } else if (agent === "*") {
        hasWildcardGroup = true;
      }
      continue;
    }

    if (phase === "none") continue;

    if (key === "disallow" || key === "allow" || key === "crawl-delay") {
      phase = "rules";
      const isSpecific = matchesSpecificAgent(currentAgents);
      const isWildcard = matchesWildcardAgent(currentAgents);

      if (!isSpecific && !isWildcard) continue;

      if (isSpecific) hasSpecificGroup = true;
      if (isWildcard) hasWildcardGroup = true;

      if (key === "disallow" && value.length > 0) {
        if (isSpecific) specificRules.push({ type: "disallow", path: value });
        if (isWildcard) wildcardRules.push({ type: "disallow", path: value });
      } else if (key === "allow" && value.length > 0) {
        if (isSpecific) specificRules.push({ type: "allow", path: value });
        if (isWildcard) wildcardRules.push({ type: "allow", path: value });
      } else if (key === "crawl-delay") {
        const sec = parseFloat(value);
        if (!isNaN(sec) && sec > 0) {
          const ms = Math.round(sec * 1000);
          if (isSpecific) specificCrawlDelay = ms;
          if (isWildcard) wildcardCrawlDelay = ms;
        }
      }
    }
  }

  // RFC 9309 Section 2.2.1: Select specific matching group(s) exclusively if present;
  // fall back to '*' wildcard group ONLY when no specific User-agent group matched.
  const activeRules = hasSpecificGroup
    ? specificRules
    : hasWildcardGroup
    ? wildcardRules
    : [];
  const crawlDelayMs = hasSpecificGroup ? specificCrawlDelay : wildcardCrawlDelay;

  let bestMatch: { type: "allow" | "disallow"; path: string; length: number } | null = null;

  for (const rule of activeRules) {
    const matches = rule.path === "/" || normalizedPath.startsWith(rule.path);
    if (!matches) continue;

    const len = rule.path.length;
    if (
      !bestMatch ||
      len > bestMatch.length ||
      (len === bestMatch.length && rule.type === "allow" && bestMatch.type === "disallow")
    ) {
      bestMatch = { type: rule.type, path: rule.path, length: len };
    }
  }

  if (bestMatch && bestMatch.type === "disallow") {
    return {
      allowed: false,
      reason: `Ruta "${targetPath}" expresamente denegada por directiva Disallow: ${bestMatch.path}`,
      crawlDelayMs,
    };
  }

  return { allowed: true, crawlDelayMs };
}

// ─── SSRF-Hardened Pinned-IP HTTP Transport & Safe Downloader ─────────────────

export interface DnsAddressRecord {
  address: string;
  family: 4 | 6;
}

export type DnsLookupImpl = (hostname: string) => Promise<DnsAddressRecord[]>;

export interface SafeHttpResponse {
  status: number;
  headers: Record<string, string | undefined>;
  body: string;
}

export type PinnedTransportImpl = (params: {
  url: URL;
  pinnedIp: string;
  pinnedFamily: 4 | 6;
  headers: Record<string, string>;
  timeoutMs: number;
  maxBytes: number;
  allowedContentTypes?: string[];
  truncateOnMaxBytes?: boolean;
}) => Promise<SafeHttpResponse>;

export interface CrawlFetchOptions {
  dnsLookupImpl?: DnsLookupImpl;
  pinnedTransportImpl?: PinnedTransportImpl;
  userAgent?: string;
  defaultDelayMs?: number;
  maxRetries?: number;
  maxBytes?: number;
  timeoutMs?: number;
  sleepImpl?: (ms: number) => Promise<void>;
  robotsCache?: Map<string, RobotsCacheEntry>;
  nowImpl?: () => number;
}

export interface RobotsCacheEntry {
  status: "allow_all" | "disallow_all" | "rules";
  content?: string;
  reason?: string;
  expiresAt: number;
}

const defaultRobotsCache = new Map<string, RobotsCacheEntry>();
const domainLastRequestAt = new Map<string, number>();

export function clearRobotsCache(): void {
  defaultRobotsCache.clear();
}

async function defaultSleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function defaultDnsLookupImpl(hostname: string): Promise<DnsAddressRecord[]> {
  const bare = hostname.replace(/^\[|\]$/g, "");
  const ipVer = isIP(bare);
  if (ipVer === 4 || ipVer === 6) {
    return [{ address: bare, family: ipVer }];
  }
  const records = await dnsLookup(bare, { all: true, verbatim: true });
  return records.map((r) => ({
    address: r.address,
    family: r.family === 6 ? 6 : 4,
  }));
}

/**
 * Resolves A/AAAA records and verifies EVERY resolved IP is a public global address.
 * Fails closed if DNS returns empty or contains ANY private/loopback/link-local/reserved IP.
 */
export async function resolveAndValidateDns(
  hostname: string,
  dnsFn: DnsLookupImpl = defaultDnsLookupImpl
): Promise<{ ok: true; pinned: DnsAddressRecord } | { ok: false; reason: string }> {
  try {
    const records = await dnsFn(hostname);
    if (!records || records.length === 0) {
      return { ok: false, reason: `DNS sin registros A/AAAA para ${hostname}` };
    }
    for (const rec of records) {
      if (!isPublicGlobalIp(rec.address)) {
        return {
          ok: false,
          reason: `Resolución DNS devolvió IP no pública (${rec.address}) para ${hostname}`,
        };
      }
    }
    return { ok: true, pinned: records[0] };
  } catch (err) {
    return {
      ok: false,
      reason: `Error de resolución DNS para ${hostname}: ${err instanceof Error ? err.message : "desconocido"}`,
    };
  }
}

function isContentTypeAllowed(contentTypeHeader: string | undefined, allowedList: string[]): boolean {
  if (!contentTypeHeader) return false;
  const mime = contentTypeHeader.split(";")[0].trim().toLowerCase();
  return allowedList.includes(mime);
}

/**
 * Executes a single HTTP/HTTPS request pinned directly to `pinnedIp` via custom `lookup`,
 * preserving Host header and TLS SNI (`servername`) to prevent DNS rebinding.
 * Never follows redirects automatically. Reads response in bounded chunks.
 */
async function defaultPinnedTransport(params: {
  url: URL;
  pinnedIp: string;
  pinnedFamily: 4 | 6;
  headers: Record<string, string>;
  timeoutMs: number;
  maxBytes: number;
  allowedContentTypes?: string[];
  truncateOnMaxBytes?: boolean;
}): Promise<SafeHttpResponse> {
  return await new Promise((resolve, reject) => {
    const isHttps = params.url.protocol === "https:";
    const mod = isHttps ? https : http;
    const port = params.url.port ? parseInt(params.url.port, 10) : isHttps ? 443 : 80;
    const hostname = params.url.hostname.replace(/^\[|\]$/g, "");

    let settled = false;
    let req: http.ClientRequest | null = null;
    let resRef: http.IncomingMessage | null = null;

    const cleanup = () => {
      clearTimeout(timer);
      if (resRef && !resRef.destroyed) resRef.destroy();
      if (req && !req.destroyed) req.destroy();
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const timer = setTimeout(() => {
      fail(new Error(`Timeout de conexión/lectura (${params.timeoutMs}ms)`));
    }, params.timeoutMs);

    const reqOptions: https.RequestOptions = {
      protocol: params.url.protocol,
      hostname,
      port,
      path: `${params.url.pathname}${params.url.search}`,
      method: "GET",
      headers: {
        ...params.headers,
        Host: params.url.host,
      },
      // Pin socket to already-validated IP so Node never re-resolves DNS
      lookup: ((_h: string, _o: unknown, cb: (err: NodeJS.ErrnoException | null, address: string, family: number) => void) => {
        cb(null, params.pinnedIp, params.pinnedFamily);
      }) as unknown as http.RequestOptions["lookup"],
      ...(isHttps ? { servername: hostname } : {}),
    };

    req = mod.request(reqOptions, (res) => {
      resRef = res;
      const status = res.statusCode ?? 0;
      const normalizedHeaders: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(res.headers)) {
        normalizedHeaders[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
      }

      // If redirect, return immediately without reading body
      if (status >= 300 && status < 400) {
        settled = true;
        cleanup();
        resolve({ status, headers: normalizedHeaders, body: "" });
        return;
      }

      // Validate Content-Type on 2xx responses if configured
      if (status >= 200 && status < 300 && params.allowedContentTypes) {
        if (!isContentTypeAllowed(normalizedHeaders["content-type"], params.allowedContentTypes)) {
          fail(new Error(`Content-Type no permitido: ${normalizedHeaders["content-type"] ?? "ausente"}`));
          return;
        }
      }

      // Reject early if Content-Length exceeds maxBytes (when not truncating)
      const contentLen = normalizedHeaders["content-length"]
        ? parseInt(normalizedHeaders["content-length"], 10)
        : NaN;
      if (!params.truncateOnMaxBytes && !isNaN(contentLen) && contentLen > params.maxBytes) {
        fail(new Error(`Respuesta excede límite de tamaño (${contentLen} > ${params.maxBytes} bytes)`));
        return;
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;

      res.on("data", (chunk: Buffer) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (totalBytes + buf.length > params.maxBytes) {
          if (params.truncateOnMaxBytes) {
            const remaining = params.maxBytes - totalBytes;
            if (remaining > 0) chunks.push(buf.subarray(0, remaining));
            settled = true;
            const body = Buffer.concat(chunks).toString("utf8");
            cleanup();
            resolve({ status, headers: normalizedHeaders, body });
            return;
          }
          fail(new Error(`Cuerpo de respuesta excede el límite de ${params.maxBytes} bytes`));
          return;
        }
        totalBytes += buf.length;
        chunks.push(buf);
      });

      res.on("end", () => {
        if (settled) return;
        settled = true;
        const body = Buffer.concat(chunks).toString("utf8");
        cleanup();
        resolve({ status, headers: normalizedHeaders, body });
      });

      res.on("error", (err) => fail(err));
    });

    req.on("error", (err) => fail(err));
    req.end();
  });
}

/**
 * Performs an SSRF-safe HTTP GET with manual redirect following (max 5 hops),
 * DNS/IP validation on every hop, and no HTTPS->HTTP downgrade.
 */
async function safeHttpGetWithRedirects(
  initialUrl: URL,
  options: {
    dnsLookupImpl: DnsLookupImpl;
    pinnedTransportImpl: PinnedTransportImpl;
    headers: Record<string, string>;
    timeoutMs: number;
    maxBytes: number;
    allowedContentTypes?: string[];
    truncateOnMaxBytes?: boolean;
    allowPrivatePaths?: boolean;
  }
): Promise<{ ok: true; response: SafeHttpResponse; finalUrl: URL } | { ok: false; reason: string }> {
  let currentUrl = initialUrl;
  const visited = new Set<string>([currentUrl.toString()]);

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const dnsCheck = await resolveAndValidateDns(currentUrl.hostname, options.dnsLookupImpl);
    if (!dnsCheck.ok) {
      return { ok: false, reason: dnsCheck.reason };
    }

    let response: SafeHttpResponse;
    try {
      response = await options.pinnedTransportImpl({
        url: currentUrl,
        pinnedIp: dnsCheck.pinned.address,
        pinnedFamily: dnsCheck.pinned.family,
        headers: options.headers,
        timeoutMs: options.timeoutMs,
        maxBytes: options.maxBytes,
        allowedContentTypes: options.allowedContentTypes,
        truncateOnMaxBytes: options.truncateOnMaxBytes,
      });
    } catch (err) {
      return {
        ok: false,
        reason: err instanceof Error ? err.message : "Error de transporte HTTP",
      };
    }

    if (response.status >= 300 && response.status < 400) {
      if (hop === MAX_REDIRECT_HOPS) {
        return { ok: false, reason: `Máximo de redirecciones (${MAX_REDIRECT_HOPS}) excedido` };
      }
      const location = response.headers["location"];
      if (!location) {
        return { ok: false, reason: `Redirección HTTP ${response.status} sin cabecera Location` };
      }

      let nextUrlRaw: string;
      try {
        nextUrlRaw = new URL(location, currentUrl).toString();
      } catch {
        return { ok: false, reason: `Location de redirección malformada: ${location}` };
      }

      const nextValidation = validateOfficialUrl(nextUrlRaw, {
        allowPrivatePaths: options.allowPrivatePaths,
      });
      if (!nextValidation.valid || !nextValidation.url) {
        return { ok: false, reason: `Redirección bloqueada: ${nextValidation.reason}` };
      }

      if (currentUrl.protocol === "https:" && nextValidation.url.protocol === "http:") {
        return { ok: false, reason: "Downgrade de protocolo HTTPS a HTTP prohibido en redirección" };
      }

      const normalizedNext = nextValidation.url.toString();
      if (visited.has(normalizedNext)) {
        return { ok: false, reason: `Bucle de redirecciones detectado hacia ${normalizedNext}` };
      }
      visited.add(normalizedNext);
      currentUrl = nextValidation.url;
      continue;
    }

    return { ok: true, response, finalUrl: currentUrl };
  }

  return { ok: false, reason: "Máximo de redirecciones excedido" };
}

export interface PageFetchResult {
  fetched: boolean;
  blockedByRobots: boolean;
  content?: string;
  contentHash?: string;
  reason?: string;
}

const ALLOWED_PAGE_MIME_TYPES = ["text/html", "application/xhtml+xml", "text/plain"];
const ALLOWED_ROBOTS_MIME_TYPES = ["text/plain", "text/html"];

/**
 * Evaluates robots.txt on the target origin (RFC 9309 + SSRF protection + 24h cache),
 * enforces Crawl-delay & backoff, and downloads the operator's real page content safely.
 */
export async function fetchOperatorPageWithCompliance(
  targetUrl: string,
  options: CrawlFetchOptions = {}
): Promise<PageFetchResult> {
  const urlCheck = validateOfficialUrl(targetUrl);
  if (!urlCheck.valid || !urlCheck.url) {
    return { fetched: false, blockedByRobots: false, reason: urlCheck.reason };
  }

  const parsedUrl = urlCheck.url;
  const dnsFn = options.dnsLookupImpl ?? defaultDnsLookupImpl;
  const transportFn = options.pinnedTransportImpl ?? defaultPinnedTransport;
  const userAgent = options.userAgent ?? "AeroValetBot";
  const sleepFn = options.sleepImpl ?? defaultSleep;
  const maxRetries = options.maxRetries ?? 2;
  const maxBytes = options.maxBytes ?? PAGE_MAX_BYTES;
  const timeoutMs = options.timeoutMs ?? 10000;
  const cache = options.robotsCache ?? defaultRobotsCache;
  const nowFn = options.nowImpl ?? Date.now;

  // 1. Evaluate robots.txt (cache + RFC 9309 + SSRF protection)
  const originKey = parsedUrl.origin.toLowerCase();
  const now = nowFn();
  let cacheEntry = cache.get(originKey);

  if (!cacheEntry || cacheEntry.expiresAt <= now) {
    const robotsUrl = new URL(`${parsedUrl.origin}/robots.txt`);
    const robotsRes = await safeHttpGetWithRedirects(robotsUrl, {
      dnsLookupImpl: dnsFn,
      pinnedTransportImpl: transportFn,
      headers: { "User-Agent": userAgent, Accept: "text/plain" },
      timeoutMs: Math.min(timeoutMs, 5000),
      maxBytes: ROBOTS_MAX_BYTES,
      allowedContentTypes: ALLOWED_ROBOTS_MIME_TYPES,
      truncateOnMaxBytes: true,
      allowPrivatePaths: true,
    });

    if (!robotsRes.ok) {
      // Network error / timeout / SSRF block on robots.txt -> FAIL CLOSED
      return {
        fetched: false,
        blockedByRobots: true,
        reason: `Error descargando robots.txt (política fail-closed): ${robotsRes.reason}`,
      };
    }

    const rStatus = robotsRes.response.status;
    if (rStatus >= 200 && rStatus < 300) {
      cacheEntry = {
        status: "rules",
        content: robotsRes.response.body,
        expiresAt: now + ROBOTS_CACHE_TTL_MS,
      };
      cache.set(originKey, cacheEntry);
    } else if (rStatus === 401 || rStatus === 403 || rStatus === 429) {
      // Conservative policy for 401/403/429 -> Disallow
      cacheEntry = {
        status: "disallow_all",
        reason: `robots.txt devolvió HTTP ${rStatus} (política conservadora: desautorizado)`,
        expiresAt: now + ROBOTS_CACHE_TTL_MS,
      };
      cache.set(originKey, cacheEntry);
    } else if (rStatus >= 400 && rStatus < 500) {
      // 404/410/other 4xx per RFC 9309 -> treat as unavailable (allow)
      cacheEntry = {
        status: "allow_all",
        expiresAt: now + ROBOTS_CACHE_TTL_MS,
      };
      cache.set(originKey, cacheEntry);
    } else {
      // 5xx or unexpected status -> FAIL CLOSED (disallow all, do not cache long)
      return {
        fetched: false,
        blockedByRobots: true,
        reason: `robots.txt devolvió HTTP ${rStatus} (error de servidor: desautorizado)`,
      };
    }
  }

  let crawlDelayMs = options.defaultDelayMs ?? 1000;
  if (cacheEntry.status === "disallow_all") {
    return {
      fetched: false,
      blockedByRobots: true,
      reason: cacheEntry.reason ?? "Desautorizado por política de robots.txt",
    };
  }
  if (cacheEntry.status === "rules" && cacheEntry.content !== undefined) {
    // Apply rules against ORIGINAL host path even if robots.txt redirected
    const robotsCheck = validateRobotsRules(
      cacheEntry.content,
      `${parsedUrl.pathname}${parsedUrl.search}`,
      userAgent
    );
    if (robotsCheck.crawlDelayMs && robotsCheck.crawlDelayMs > crawlDelayMs) {
      crawlDelayMs = robotsCheck.crawlDelayMs;
    }
    if (!robotsCheck.allowed) {
      return {
        fetched: false,
        blockedByRobots: true,
        reason: robotsCheck.reason,
      };
    }
  }

  // 2. Enforce per-domain rate limiting
  const domain = parsedUrl.hostname.toLowerCase();
  const lastAt = domainLastRequestAt.get(domain);
  if (lastAt !== undefined) {
    const elapsed = nowFn() - lastAt;
    if (elapsed < crawlDelayMs) {
      await sleepFn(crawlDelayMs - elapsed);
    }
  }

  // 3. Download page with SSRF-protected redirects, bounded body, and exponential backoff
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    domainLastRequestAt.set(domain, nowFn());
    const pageRes = await safeHttpGetWithRedirects(parsedUrl, {
      dnsLookupImpl: dnsFn,
      pinnedTransportImpl: transportFn,
      headers: {
        "User-Agent": userAgent,
        Accept: "text/html,application/xhtml+xml,text/plain",
      },
      timeoutMs,
      maxBytes,
      allowedContentTypes: ALLOWED_PAGE_MIME_TYPES,
      truncateOnMaxBytes: false,
      allowPrivatePaths: false,
    });

    if (!pageRes.ok) {
      return { fetched: false, blockedByRobots: false, reason: pageRes.reason };
    }

    const status = pageRes.response.status;
    if (status === 429 || status >= 500) {
      if (attempt < maxRetries) {
        const backoffMs = crawlDelayMs * Math.pow(2, attempt + 1);
        await sleepFn(backoffMs);
        continue;
      }
      return { fetched: false, blockedByRobots: false, reason: `HTTP ${status}` };
    }

    if (status < 200 || status >= 300) {
      return { fetched: false, blockedByRobots: false, reason: `HTTP ${status}` };
    }

    const content = pageRes.response.body;
    if (!content || content.trim().length === 0) {
      return { fetched: false, blockedByRobots: false, reason: "Contenido vacío" };
    }

    return {
      fetched: true,
      blockedByRobots: false,
      content,
      contentHash: computeContentHash(content),
    };
  }

  return { fetched: false, blockedByRobots: false, reason: "Reintentos agotados" };
}

/**
 * Extracts verifiable tariff bands strictly from downloaded HTML/text content.
 * Requires explicit duration intervals AND explicit EUR prices. Never invents prices.
 */
export function extractTariffBandsFromContent(content: string): NormalizedTariffBandInput[] {
  const text = content
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!text) return [];

  const bands: NormalizedTariffBandInput[] = [];
  const seenIntervals = new Set<string>();

  const dayRegex = /(\d{1,2})\s*(?:d[ií]as?|d)\s*(?::|-|a|por)?\s*(\d{1,4}(?:[.,]\d{1,2})?)\s*(?:€|eur\b)/gi;
  let match: RegExpExecArray | null;

  while ((match = dayRegex.exec(text)) !== null) {
    const days = parseInt(match[1], 10);
    const priceEur = parseFloat(match[2].replace(",", "."));
    if (isNaN(days) || days < 1 || days > 90 || isNaN(priceEur) || priceEur <= 0) continue;

    const minHours = days === 1 ? 0 : (days - 1) * 24 + 1;
    const maxHours = days * 24;
    const key = `${minHours}-${maxHours}`;
    if (seenIntervals.has(key)) continue;
    seenIntervals.add(key);

    bands.push({
      name: `${days} ${days === 1 ? "Día" : "Días"}`,
      minDurationHours: minHours,
      maxDurationHours: maxHours,
      priceAmount: Math.round(priceEur * 100),
      currency: "EUR",
      pricingUnit: "flat_stay",
      evidenceSnippet: match[0].trim(),
    });
  }

  return bands.sort((a, b) => a.minDurationHours - b.minDurationHours);
}

// ─── Search Provider Architecture ─────────────────────────────────────────────

export interface WebSearchProvider {
  name: string;
  isTestOnly?: boolean;
  searchOperatorSites(
    airport: TargetAirport,
    modality: "valet" | "shuttle"
  ): Promise<DiscoveredOperatorCandidate[]>;
}

export class GoogleCustomSearchProvider implements WebSearchProvider {
  name = "GoogleCustomSearchProvider";
  private apiKey?: string;
  private cx?: string;

  constructor() {
    this.apiKey = process.env.GOOGLE_SEARCH_API_KEY;
    this.cx = process.env.GOOGLE_SEARCH_CX;
  }

  async searchOperatorSites(
    airport: TargetAirport,
    modality: "valet" | "shuttle"
  ): Promise<DiscoveredOperatorCandidate[]> {
    if (!this.apiKey || !this.cx) {
      throw new Error(
        "GoogleCustomSearchProvider requires GOOGLE_SEARCH_API_KEY and GOOGLE_SEARCH_CX environment variables"
      );
    }
    const query = encodeURIComponent(`parking ${modality} aeropuerto ${airport.city} tarifas precios`);
    const endpoint = `https://www.googleapis.com/customsearch/v1?key=${this.apiKey}&cx=${this.cx}&q=${query}`;
    const res = await fetch(endpoint, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) {
      throw new Error(`Google Search API error ${res.status}: ${res.statusText}`);
    }
    const data = await res.json();
    const items = data.items || [];
    return items.map((item: { title: string; link: string; snippet?: string; displayLink?: string }) => ({
      domain: extractNormalizedDomain(item.displayLink || item.link),
      officialUrl: item.link,
      companyName: item.title,
      airportIata: airport.iataCode,
      modality,
      address: "",
      hasPublishedTariff: false,
      evidenceSnippet: item.snippet,
    }));
  }
}

export class BingWebSearchProvider implements WebSearchProvider {
  name = "BingWebSearchProvider";
  private apiKey?: string;

  constructor() {
    this.apiKey = process.env.BING_SEARCH_API_KEY;
  }

  async searchOperatorSites(
    airport: TargetAirport,
    modality: "valet" | "shuttle"
  ): Promise<DiscoveredOperatorCandidate[]> {
    if (!this.apiKey) {
      throw new Error("BingWebSearchProvider requires BING_SEARCH_API_KEY environment variable");
    }
    const query = encodeURIComponent(`parking ${modality} aeropuerto ${airport.city} tarifas`);
    const endpoint = `https://api.bing.microsoft.com/v7.0/search?q=${query}`;
    const res = await fetch(endpoint, {
      headers: { "Ocp-Apim-Subscription-Key": this.apiKey },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) {
      throw new Error(`Bing Search API error ${res.status}: ${res.statusText}`);
    }
    const data = await res.json();
    const webPages = data.webPages?.value || [];
    return webPages.map((page: { name: string; url: string; snippet?: string }) => ({
      domain: extractNormalizedDomain(page.url),
      officialUrl: page.url,
      companyName: page.name,
      airportIata: airport.iataCode,
      modality,
      address: "",
      hasPublishedTariff: false,
      evidenceSnippet: page.snippet,
    }));
  }
}

export class SerpApiSearchProvider implements WebSearchProvider {
  name = "SerpApiSearchProvider";
  private apiKey?: string;

  constructor() {
    this.apiKey = process.env.SERPAPI_API_KEY;
  }

  async searchOperatorSites(
    airport: TargetAirport,
    modality: "valet" | "shuttle"
  ): Promise<DiscoveredOperatorCandidate[]> {
    if (!this.apiKey) {
      throw new Error("SerpApiSearchProvider requires SERPAPI_API_KEY environment variable");
    }
    const query = encodeURIComponent(`parking ${modality} aeropuerto ${airport.city} tarifas`);
    const endpoint = `https://serpapi.com/search.json?engine=google&q=${query}&api_key=${this.apiKey}`;
    const res = await fetch(endpoint, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) {
      throw new Error(`SerpAPI error ${res.status}: ${res.statusText}`);
    }
    const data = await res.json();
    const organic = data.organic_results || [];
    return organic.map((item: { title: string; link: string; snippet?: string }) => ({
      domain: extractNormalizedDomain(item.link),
      officialUrl: item.link,
      companyName: item.title,
      airportIata: airport.iataCode,
      modality,
      address: "",
      hasPublishedTariff: false,
      evidenceSnippet: item.snippet,
    }));
  }
}

export class OperatorDirectFeedProvider implements WebSearchProvider {
  name = "OperatorDirectFeedProvider";
  constructor(private feedCandidates: DiscoveredOperatorCandidate[] = []) {}

  async searchOperatorSites(
    airport: TargetAirport,
    modality: "valet" | "shuttle"
  ): Promise<DiscoveredOperatorCandidate[]> {
    return this.feedCandidates.filter(
      (c) => c.airportIata === airport.iataCode && c.modality === modality
    );
  }
}

export class TestCuratedCatalogProvider implements WebSearchProvider {
  name = "TestCuratedCatalogProvider";
  isTestOnly = true;

  async searchOperatorSites(
    airport: TargetAirport,
    modality: "valet" | "shuttle"
  ): Promise<DiscoveredOperatorCandidate[]> {
    const catalog: Record<string, DiscoveredOperatorCandidate[]> = {
      MAD: [
        {
          domain: "aparcamadridvalet.es",
          officialUrl: "https://aparcamadridvalet.es/tarifas",
          companyName: "AparcaMadrid Valet T1-T4",
          legalName: "AparcaMadrid Operaciones Aeroportuarias S.L.",
          airportIata: "MAD",
          modality: "valet",
          address: "Terminales T1, T2 y T4 - Vía de Salidas, 28042 Madrid",
          hasPublishedTariff: false,
          evidenceSnippet: "Fragmento de búsqueda: AparcaMadrid Valet T1-T4",
        },
        {
          domain: "corporativo-flotas-barajas.es",
          officialUrl: "https://corporativo-flotas-barajas.es",
          companyName: "Barajas Corporate Fleet Parking",
          legalName: "Logística y Flotas Aeroportuarias S.L.",
          airportIata: "MAD",
          modality: "valet",
          address: "Avenida de la Hispanidad s/n, 28042 Madrid",
          hasPublishedTariff: false,
        },
      ],
      BCN: [
        {
          domain: "bcnvaletexpress.es",
          officialUrl: "https://bcnvaletexpress.es/tarifas",
          companyName: "BCN Valet Terminal T1/T2",
          legalName: "Serveis de Valet Aeroport Barcelona S.L.",
          airportIata: "BCN",
          modality: "valet",
          address: "Aeroport Josep Tarradellas Barcelona-El Prat, 08820 El Prat de Llobregat",
          hasPublishedTariff: false,
          evidenceSnippet: "Fragmento de búsqueda: BCN Valet Terminal T1/T2",
        },
      ],
    };

    const airportCandidates = catalog[airport.iataCode] ?? [];
    return airportCandidates.filter((c) => c.modality === modality);
  }
}

// ─── Provider Factory Helper ──────────────────────────────────────────────────

export function createSearchProvider(
  providerName?: string,
  directFeedCandidates: DiscoveredOperatorCandidate[] = []
): WebSearchProvider {
  const chosen = (providerName || process.env.MARKET_ACQUISITION_PROVIDER || "").trim().toLowerCase();

  if (!chosen) {
    throw new Error(
      "PROVIDER_REQUIRED: Debe seleccionar explícitamente un proveedor real (google, bing, serpapi, direct_feed). No hay proveedor de pruebas predeterminado."
    );
  }

  if ((chosen === "curated_test" || chosen === "test") && process.env.NODE_ENV === "production") {
    throw new Error(
      "TEST_PROVIDER_FORBIDDEN_IN_PRODUCTION: El proveedor sintético 'curated_test' está estrictamente prohibido en producción."
    );
  }

  switch (chosen) {
    case "google":
      return new GoogleCustomSearchProvider();
    case "bing":
      return new BingWebSearchProvider();
    case "serpapi":
      return new SerpApiSearchProvider();
    case "direct_feed":
    case "operator_direct_feed":
      return new OperatorDirectFeedProvider(directFeedCandidates);
    case "curated_test":
    case "test":
      return new TestCuratedCatalogProvider();
    default:
      throw new Error(`UNKNOWN_PROVIDER: Proveedor de adquisición desconocido "${chosen}"`);
  }
}

// ─── Deduplication & Ambiguity Detection Engine ───────────────────────────────

function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]/g, "");
}

const GENERIC_ADDRESS_FRAGMENTS = [
  "cercaniasaeropuerto",
  "recintoaeroportuario",
  "zonaaeroportuaria",
  "aeropuertomad",
  "aeropuertobcn",
  "aeropuertoagp",
  "aeropuertoalc",
  "aeropuertovlc",
];

function isGenericAddress(address?: string | null): boolean {
  if (!address) return true;
  const norm = normalizeText(address);
  if (norm.length < 15) return true;
  return GENERIC_ADDRESS_FRAGMENTS.some((frag) => norm.startsWith(frag) && norm.length < frag.length + 6);
}

export interface OperatorMatchIdentity {
  domain?: string;
  sourceUrl?: string;
  legalName?: string;
  companyName?: string;
  address?: string;
  latitude?: number | null;
  longitude?: number | null;
  airportIata?: string;
  modality?: "valet" | "shuttle";
}

export function isDuplicateOperator(a: OperatorMatchIdentity, b: OperatorMatchIdentity): boolean {
  if (a.airportIata && b.airportIata && a.airportIata !== b.airportIata) {
    return false;
  }
  if (a.modality && b.modality && a.modality !== b.modality) {
    return false;
  }

  const domA = extractNormalizedDomain(a.domain || a.sourceUrl || "");
  const domB = extractNormalizedDomain(b.domain || b.sourceUrl || "");

  if (domA && domB && domA === domB) {
    return true;
  }

  if (a.legalName && b.legalName) {
    const normA = normalizeText(a.legalName);
    const normB = normalizeText(b.legalName);
    if (normA.length > 5 && normA === normB) {
      return true;
    }
  }

  if (
    typeof a.latitude === "number" &&
    typeof a.longitude === "number" &&
    typeof b.latitude === "number" &&
    typeof b.longitude === "number" &&
    Math.abs(a.latitude - b.latitude) < 0.001 &&
    Math.abs(a.longitude - b.longitude) < 0.001
  ) {
    return true;
  }

  if (!isGenericAddress(a.address) && !isGenericAddress(b.address)) {
    const normAddrA = normalizeText(a.address!);
    const normAddrB = normalizeText(b.address!);
    if (normAddrA === normAddrB) {
      return true;
    }
  }

  return false;
}

export function isAmbiguousOperatorMatch(a: OperatorMatchIdentity, b: OperatorMatchIdentity): boolean {
  if (isDuplicateOperator(a, b)) return false;

  const sameAirportAndModality =
    (!a.airportIata || !b.airportIata || a.airportIata === b.airportIata) &&
    (!a.modality || !b.modality || a.modality === b.modality);

  if (!sameAirportAndModality) return false;

  if (a.companyName && b.companyName) {
    const compA = normalizeText(a.companyName);
    const compB = normalizeText(b.companyName);
    if (compA.length > 6 && compA === compB) {
      return true;
    }
  }

  return false;
}

// ─── Robust RFC 4180 CSV Parser & Importer ────────────────────────────────────

export interface CsvParseError {
  row: number;
  error: string;
}

export interface CsvImportResult {
  validRecords: IngestedFacilityRecord[];
  errors: CsvParseError[];
}

export function tokenizeRfc4180Csv(csvText: string): string[][] {
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentField = "";
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i++) {
    const char = csvText[i];
    const nextChar = csvText[i + 1];

    if (inQuotes) {
      if (char === '"') {
        if (nextChar === '"') {
          currentField += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        currentField += char;
      }
    } else {
      if (char === '"') {
        inQuotes = true;
      } else if (char === ",") {
        currentRow.push(currentField);
        currentField = "";
      } else if (char === "\r") {
        if (nextChar === "\n") i++;
        currentRow.push(currentField);
        rows.push(currentRow);
        currentRow = [];
        currentField = "";
      } else if (char === "\n") {
        currentRow.push(currentField);
        rows.push(currentRow);
        currentRow = [];
        currentField = "";
      } else {
        currentField += char;
      }
    }
  }

  if (currentField.length > 0 || currentRow.length > 0) {
    currentRow.push(currentField);
    rows.push(currentRow);
  }

  return rows.filter((r) => r.length > 0 && r.some((c) => c.trim().length > 0));
}

function resolveFeatureWithEvidence(
  declaredStatus: string | undefined,
  evidenceText: string | undefined
): { status: FeatureVerificationStatus; evidence?: string } {
  const trimmedEvidence = (evidenceText ?? "").trim();
  const normalized = (declaredStatus ?? "").trim().toLowerCase();

  if (normalized === "not_available" && trimmedEvidence.length >= 5) {
    return { status: "not_available", evidence: trimmedEvidence };
  }

  if ((normalized === "verified" || normalized === "true") && trimmedEvidence.length >= 5) {
    return { status: "verified", evidence: trimmedEvidence };
  }

  return { status: "unknown" };
}

export function importTariffCsv(
  csvContent: string,
  retrievedAt = new Date().toISOString()
): CsvImportResult {
  const contentHash = computeContentHash(csvContent);
  const rows = tokenizeRfc4180Csv(csvContent);

  if (rows.length < 2) {
    return {
      validRecords: [],
      errors: [{ row: 0, error: "El archivo CSV debe contener cabecera y al menos una fila de datos" }],
    };
  }

  const header = rows[0].map((c) => c.trim().toLowerCase());
  const expectedCols = ["operator_name", "airport_iata", "modality", "source_url", "min_hours", "max_hours", "price_eur"];
  for (const col of expectedCols) {
    if (!header.includes(col)) {
      return {
        validRecords: [],
        errors: [{ row: 0, error: `Columna obligatoria ausente en CSV: ${col}` }],
      };
    }
  }

  const errors: CsvParseError[] = [];
  const recordsByOperator: Record<string, IngestedFacilityRecord> = {};

  for (let r = 1; r < rows.length; r++) {
    const cols = rows[r];
    const rowMap: Record<string, string> = {};
    header.forEach((h, idx) => {
      rowMap[h] = (cols[idx] ?? "").trim();
    });

    const opName = rowMap["operator_name"];
    if (!opName) {
      errors.push({ row: r, error: "El nombre del operador no puede estar vacío" });
      continue;
    }

    const airportIata = rowMap["airport_iata"].toUpperCase();
    if (!TARGET_AIRPORTS.some((a) => a.iataCode === airportIata)) {
      errors.push({ row: r, error: `Código de aeropuerto IATA inválido o no soportado: "${airportIata}"` });
      continue;
    }

    const sourceUrl = rowMap["source_url"];
    const urlCheck = validateOfficialUrl(sourceUrl);
    if (!urlCheck.valid) {
      errors.push({ row: r, error: `source_url inválida: ${urlCheck.reason}` });
      continue;
    }

    const minHours = parseInt(rowMap["min_hours"], 10);
    const maxHours = parseInt(rowMap["max_hours"], 10);
    const priceEuros = parseFloat(rowMap["price_eur"]);

    if (isNaN(minHours) || minHours < 0) {
      errors.push({ row: r, error: `min_hours debe ser un entero no negativo (recibido: "${rowMap["min_hours"]}")` });
      continue;
    }
    if (isNaN(maxHours) || maxHours <= minHours) {
      errors.push({ row: r, error: `max_hours (${maxHours}) debe ser estrictamente mayor que min_hours (${minHours})` });
      continue;
    }
    if (isNaN(priceEuros) || priceEuros <= 0) {
      errors.push({ row: r, error: `price_eur debe ser un número positivo (recibido: "${rowMap["price_eur"]}")` });
      continue;
    }

    const opSlug = rowMap["operator_slug"] || opName.toLowerCase().replace(/[^a-z0-9]/g, "-");
    const rawModality = (rowMap["modality"] ?? "").trim().toLowerCase();
    if (rawModality !== "valet" && rawModality !== "shuttle") {
      errors.push({
        row: r,
        error: `modality obligatoria (debe ser 'valet' o 'shuttle'; recibido: "${rowMap["modality"] ?? ""}")`,
      });
      continue;
    }
    const modality: "valet" | "shuttle" = rawModality;
    const domain = extractNormalizedDomain(sourceUrl);
    const address = rowMap["address"] || "";
    const priceAmountCents = Math.round(priceEuros * 100);
    const bandPricingUnit: TariffBandPricingUnit =
      rowMap["pricing_unit"] === "per_day" ? "per_day" : "flat_stay";

    const band: NormalizedTariffBandInput = {
      name: rowMap["band_name"] || `Tramo ${minHours}h-${maxHours}h`,
      minDurationHours: minHours,
      maxDurationHours: maxHours,
      priceAmount: priceAmountCents,
      currency: "EUR",
      pricingUnit: bandPricingUnit,
      evidenceSnippet: rowMap["evidence_snippet"] || `Línea CSV ${r}: ${minHours}h-${maxHours}h @ ${priceEuros} EUR`,
    };

    if (!recordsByOperator[`${opSlug}-${airportIata}-${modality}`]) {
      const evRes = resolveFeatureWithEvidence(rowMap["ev_charging"], rowMap["ev_charging_evidence"]);
      const washRes = resolveFeatureWithEvidence(rowMap["car_wash"], rowMap["car_wash_evidence"]);
      const covRes = resolveFeatureWithEvidence(rowMap["covered"], rowMap["covered_evidence"]);
      const cctvRes = resolveFeatureWithEvidence(rowMap["cctv_24h"], rowMap["cctv_24h_evidence"]);

      const featureEvidence: Record<string, string> = {};
      if (evRes.evidence) featureEvidence.ev_charging = evRes.evidence;
      if (washRes.evidence) featureEvidence.car_wash = washRes.evidence;
      if (covRes.evidence) featureEvidence.covered = covRes.evidence;
      if (cctvRes.evidence) featureEvidence.cctv_24h = cctvRes.evidence;

      const cancHours = parseInt(rowMap["free_canc_hours"] || "0", 10);
      const cancEvidence = (rowMap["cancellation_evidence"] ?? "").trim();

      recordsByOperator[`${opSlug}-${airportIata}-${modality}`] = {
        id: `fac-${opSlug}`,
        domain,
        operatorName: opName,
        operatorSlug: opSlug,
        airportIata,
        facilityName: `${opName} (${modality === "valet" ? "Valet" : "Shuttle"})`,
        address,
        modality,
        discoveryProvider: "csv_import",
        features: {
          evCharging: evRes.status,
          carWash: washRes.status,
          covered: covRes.status,
          cctv24h: cctvRes.status,
        },
        featureEvidence,
        cancellationPolicy: {
          freeCancellationWindowHours: isNaN(cancHours) ? 0 : cancHours,
          lateCancellationFeeBps: 5000,
          isVerified: cancEvidence.length >= 5,
          evidence: cancEvidence || undefined,
        },
        tariffSource: {
          id: `src-${opSlug}-${contentHash.slice(0, 8)}`,
          operatorId: `op-${opSlug}`,
          sourceName: `Tarifa CSV — ${opName}`,
          sourceUrl,
          sourceType: "csv_import",
          acquisitionMode: "csv",
          contentHash,
          retrievedAt,
          verificationStatus: "pending_review",
          provenanceNotes: `Importación CSV con hash ${contentHash}`,
          rawPayload: { rowCount: rows.length - 1 },
        },
        tariffBands: [],
        verificationStatus: "pending_review",
      };
    }

    recordsByOperator[`${opSlug}-${airportIata}-${modality}`].tariffBands.push(band);
  }

  return {
    validRecords: Object.values(recordsByOperator),
    errors,
  };
}

// ─── Zod-Validated JSON Feed Importer ─────────────────────────────────────────

export const TariffJsonFeedSchema = z.object({
  version: z.literal("1.0"),
  operator: z.object({
    name: z.string().min(2),
    slug: z.string().min(2),
    legalName: z.string().optional(),
    airportIata: z.string().length(3),
    modality: z.enum(["valet", "shuttle"]),
    address: z.string().min(5),
    sourceUrl: z.string().url(),
  }),
  features: z.object({
    evCharging: z.enum(["verified", "not_available", "unknown"]).default("unknown"),
    carWash: z.enum(["verified", "not_available", "unknown"]).default("unknown"),
    covered: z.enum(["verified", "not_available", "unknown"]).default("unknown"),
    cctv24h: z.enum(["verified", "not_available", "unknown"]).default("unknown"),
  }),
  featureEvidence: z
    .object({
      evCharging: z.string().optional(),
      carWash: z.string().optional(),
      covered: z.string().optional(),
      cctv24h: z.string().optional(),
    })
    .optional(),
  cancellationPolicy: z.object({
    freeCancellationWindowHours: z.number().int().nonnegative(),
    lateCancellationFeeBps: z.number().int().min(0).max(10000),
    evidence: z.string().optional(),
  }),
  tariffBands: z
    .array(
      z.object({
        name: z.string().min(1),
        minDurationHours: z.number().int().nonnegative(),
        maxDurationHours: z.number().int().positive(),
        priceAmountCents: z.number().int().positive(),
        currency: z.literal("EUR"),
        pricingUnit: z.enum(["flat_stay", "per_day"]),
        evidenceSnippet: z.string().min(3),
      })
    )
    .min(1),
});

export type TariffJsonFeedInput = z.infer<typeof TariffJsonFeedSchema>;

export function importTariffJsonFeed(
  jsonContent: string,
  retrievedAt = new Date().toISOString()
): IngestedFacilityRecord {
  const parsed = JSON.parse(jsonContent);
  const validated = TariffJsonFeedSchema.parse(parsed);

  const urlCheck = validateOfficialUrl(validated.operator.sourceUrl);
  if (!urlCheck.valid) {
    throw new Error(`sourceUrl inválida en JSON feed: ${urlCheck.reason}`);
  }

  for (const band of validated.tariffBands) {
    if (band.maxDurationHours <= band.minDurationHours) {
      throw new Error(
        `Intervalo inválido: maxDurationHours (${band.maxDurationHours}) <= minDurationHours (${band.minDurationHours})`
      );
    }
  }

  const contentHash = computeContentHash(jsonContent);
  const op = validated.operator;
  const domain = extractNormalizedDomain(op.sourceUrl);

  const evRes = resolveFeatureWithEvidence(validated.features.evCharging, validated.featureEvidence?.evCharging);
  const washRes = resolveFeatureWithEvidence(validated.features.carWash, validated.featureEvidence?.carWash);
  const covRes = resolveFeatureWithEvidence(validated.features.covered, validated.featureEvidence?.covered);
  const cctvRes = resolveFeatureWithEvidence(validated.features.cctv24h, validated.featureEvidence?.cctv24h);

  const featureEvidence: Record<string, string> = {};
  if (evRes.evidence) featureEvidence.ev_charging = evRes.evidence;
  if (washRes.evidence) featureEvidence.car_wash = washRes.evidence;
  if (covRes.evidence) featureEvidence.covered = covRes.evidence;
  if (cctvRes.evidence) featureEvidence.cctv_24h = cctvRes.evidence;

  const cancEvidence = (validated.cancellationPolicy.evidence ?? "").trim();

  return {
    id: `fac-${op.slug}`,
    domain,
    operatorName: op.name,
    operatorSlug: op.slug,
    legalName: op.legalName,
    airportIata: op.airportIata.toUpperCase(),
    facilityName: `${op.name} (${op.modality === "valet" ? "Valet" : "Shuttle"})`,
    address: op.address,
    modality: op.modality,
    discoveryProvider: "api_feed",
    features: {
      evCharging: evRes.status,
      carWash: washRes.status,
      covered: covRes.status,
      cctv24h: cctvRes.status,
    },
    featureEvidence,
    cancellationPolicy: {
      freeCancellationWindowHours: validated.cancellationPolicy.freeCancellationWindowHours,
      lateCancellationFeeBps: validated.cancellationPolicy.lateCancellationFeeBps,
      isVerified: cancEvidence.length >= 5,
      evidence: cancEvidence || undefined,
    },
    tariffSource: {
      id: `src-${op.slug}-${contentHash.slice(0, 8)}`,
      operatorId: `op-${op.slug}`,
      sourceName: `Feed JSON — ${op.name}`,
      sourceUrl: op.sourceUrl,
      sourceType: "api_feed",
      acquisitionMode: "api",
      contentHash,
      retrievedAt,
      verificationStatus: "pending_review",
      provenanceNotes: `Feed estructurado validado con hash ${contentHash}`,
      rawPayload: parsed,
    },
    tariffBands: validated.tariffBands.map((b) => ({
      name: b.name,
      minDurationHours: b.minDurationHours,
      maxDurationHours: b.maxDurationHours,
      priceAmount: b.priceAmountCents,
      currency: b.currency,
      pricingUnit: b.pricingUnit,
      evidenceSnippet: b.evidenceSnippet,
    })),
    verificationStatus: "pending_review",
  };
}

// ─── Automated Ingestion & Quality Control Pipeline ───────────────────────────

export interface IngestionRunResult {
  airportsProcessed: number;
  candidatesDiscovered: number;
  verifiedFacilitiesCount: number;
  manualConsultationCount: number;
  flaggedAmbiguousCount: number;
  rejectedUnsafeUrlCount: number;
  records: IngestedFacilityRecord[];
}

export interface IngestionPipelineOptions {
  fetchPages?: boolean;
  crawlOptions?: CrawlFetchOptions;
}

export async function runMarketIngestionPipeline(
  targetAirports: TargetAirport[] = TARGET_AIRPORTS,
  provider?: WebSearchProvider,
  options: IngestionPipelineOptions = {}
): Promise<IngestionRunResult> {
  const activeProvider = provider ?? createSearchProvider();
  const resultRecords: IngestedFacilityRecord[] = [];
  let totalCandidates = 0;
  let manualCount = 0;
  let ambiguousCount = 0;
  let rejectedUnsafeUrlCount = 0;

  for (const airport of targetAirports) {
    for (const modality of ["valet", "shuttle"] as const) {
      const candidates = await activeProvider.searchOperatorSites(airport, modality);
      totalCandidates += candidates.length;

      for (const cand of candidates) {
        // 0. Mandatory SSRF URL validation even when fetchPages is false
        const urlCheck = validateOfficialUrl(cand.officialUrl);
        if (!urlCheck.valid || !urlCheck.url) {
          rejectedUnsafeUrlCount++;
          continue;
        }

        const normalizedDomain = extractNormalizedDomain(urlCheck.url.hostname);
        const normalizedUrl = urlCheck.url.toString();

        const candIdentity: OperatorMatchIdentity = {
          domain: normalizedDomain,
          sourceUrl: normalizedUrl,
          legalName: cand.legalName,
          companyName: cand.companyName,
          address: cand.address,
          latitude: cand.latitude,
          longitude: cand.longitude,
          airportIata: airport.iataCode,
          modality: cand.modality,
        };

        // 1. Exact duplicate check against already ingested records
        const duplicate = resultRecords.find((rec) =>
          isDuplicateOperator(candIdentity, {
            domain: rec.domain,
            sourceUrl: rec.tariffSource.sourceUrl,
            legalName: rec.legalName,
            companyName: rec.operatorName,
            address: rec.address,
            latitude: rec.latitude,
            longitude: rec.longitude,
            airportIata: rec.airportIata,
            modality: rec.modality,
          })
        );

        if (duplicate) continue;

        // 2. Ambiguous match check -> flag for manual review instead of silent drop
        const isAmbiguous = resultRecords.some((rec) =>
          isAmbiguousOperatorMatch(candIdentity, {
            domain: rec.domain,
            sourceUrl: rec.tariffSource.sourceUrl,
            legalName: rec.legalName,
            companyName: rec.operatorName,
            address: rec.address,
            latitude: rec.latitude,
            longitude: rec.longitude,
            airportIata: rec.airportIata,
            modality: rec.modality,
          })
        );

        const slug = normalizedDomain.replace(/[^a-z0-9]/g, "-") || "unknown-op";

        // 3. Real page fetch with SSRF, DNS pinning & robots.txt compliance
        let downloadedContent = cand.rawHtmlContent ?? "";
        let blockedReason: string | undefined;

        if (!downloadedContent && options.fetchPages) {
          const fetchRes = await fetchOperatorPageWithCompliance(normalizedUrl, options.crawlOptions);
          if (fetchRes.fetched && fetchRes.content) {
            downloadedContent = fetchRes.content;
          } else {
            blockedReason = fetchRes.reason;
          }
        }

        const contentToHash =
          downloadedContent.length > 0
            ? downloadedContent
            : JSON.stringify({
                domain: normalizedDomain,
                companyName: cand.companyName,
                evidenceSnippet: cand.evidenceSnippet ?? "",
                airportIata: airport.iataCode,
                modality: cand.modality,
              });
        const contentHash = computeContentHash(contentToHash);

        const extractedBands =
          cand.directTariffBands && cand.directTariffBands.length > 0
            ? cand.directTariffBands
            : downloadedContent.length > 0
            ? extractTariffBandsFromContent(downloadedContent)
            : [];

        let status: TariffVerificationStatus = "pending_review";
        if (isAmbiguous) {
          status = "flagged_ambiguous";
          ambiguousCount++;
        } else {
          manualCount++;
        }

        const reviewNotes = isAmbiguous
          ? "Coincidencia ambigua detectada con otro candidato del mismo aeropuerto/modalidad. Requiere revisión manual."
          : blockedReason
          ? `Descarga omitida (${blockedReason}). Tarifa bajo consulta o pendiente de revisión manual.`
          : extractedBands.length === 0
          ? "Tarifa bajo consulta directa o pendiente de extracción/verificación. No se generan tarifas inventadas."
          : "Bandas extraídas del contenido real pendientes de verificación humana antes de publicación.";

        resultRecords.push({
          id: `cand-${slug}-${airport.iataCode.toLowerCase()}-${cand.modality}`,
          domain: normalizedDomain,
          operatorName: cand.companyName,
          operatorSlug: slug,
          legalName: cand.legalName,
          airportIata: airport.iataCode,
          facilityName: `${cand.companyName} (${cand.modality === "valet" ? "Valet" : "Shuttle"})`,
          address: cand.address || "",
          latitude: cand.latitude ?? null,
          longitude: cand.longitude ?? null,
          modality: cand.modality,
          discoveryProvider: activeProvider.name,
          features: {
            evCharging: "unknown",
            carWash: "unknown",
            covered: "unknown",
            cctv24h: "unknown",
          },
          featureEvidence: {},
          cancellationPolicy: {
            freeCancellationWindowHours: 0,
            lateCancellationFeeBps: 10000,
            isVerified: false,
          },
          tariffSource: {
            id: `src-${slug}`,
            operatorId: `cand-${slug}`,
            sourceName: `Descubrimiento — ${cand.companyName}`,
            sourceUrl: normalizedUrl,
            sourceType: "official_website",
            acquisitionMode: "web_extraction",
            contentHash,
            retrievedAt: new Date().toISOString(),
            verificationStatus: status,
            provenanceNotes: cand.evidenceSnippet
              ? `Candidato descubierto (${activeProvider.name}). Snippet: ${cand.evidenceSnippet}`
              : `Candidato descubierto (${activeProvider.name}).`,
            rawPayload: {
              summary: cand.tariffSummary,
              downloadedBytes: downloadedContent.length,
              blockedReason,
            },
          },
          tariffBands: extractedBands,
          verificationStatus: status,
          reviewNotes,
        });
      }
    }
  }

  const verifiedCount = resultRecords.filter((r) => r.verificationStatus === "verified").length;

  return {
    airportsProcessed: targetAirports.length,
    candidatesDiscovered: totalCandidates,
    verifiedFacilitiesCount: verifiedCount,
    manualConsultationCount: manualCount,
    flaggedAmbiguousCount: ambiguousCount,
    rejectedUnsafeUrlCount,
    records: resultRecords,
  };
}
