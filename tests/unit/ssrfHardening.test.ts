/**
 * Block A.6 Mandatory Unit Tests: SSRF Hardening, DNS Rebinding Protection,
 * Controlled Redirects, Bounded Downloads & RFC 9309 Robots.txt Compliance.
 *
 * All network operations use deterministic mocks (no real external/internal HTTP or DNS calls).
 */

import { describe, it, expect, beforeEach } from "vitest";
import {
  isPublicGlobalIp,
  isPublicGlobalIpv4,
  isPublicGlobalIpv6,
  validateOfficialUrl,
  validateRobotsRules,
  resolveAndValidateDns,
  fetchOperatorPageWithCompliance,
  runMarketIngestionPipeline,
  OperatorDirectFeedProvider,
  TARGET_AIRPORTS,
  clearRobotsCache,
  type DnsAddressRecord,
  type SafeHttpResponse,
} from "@/server/discovery/acquisition";

const PUBLIC_DNS = async (): Promise<DnsAddressRecord[]> => [
  { address: "93.184.216.34", family: 4 },
];

describe("Block A — SSRF Hardening & Crawler Security", () => {
  beforeEach(() => {
    clearRobotsCache();
  });

  describe("A.1 URL & IP Address Validation", () => {
    it("rejects private, loopback, link-local and cloud metadata IPv4 addresses", () => {
      expect(isPublicGlobalIpv4("10.0.0.1")).toBe(false);
      expect(isPublicGlobalIpv4("172.16.5.4")).toBe(false);
      expect(isPublicGlobalIpv4("192.168.1.10")).toBe(false);
      expect(isPublicGlobalIpv4("127.0.0.1")).toBe(false);
      expect(isPublicGlobalIpv4("169.254.169.254")).toBe(false);
      expect(isPublicGlobalIpv4("100.64.0.1")).toBe(false);
      expect(isPublicGlobalIpv4("93.184.216.34")).toBe(true);

      expect(validateOfficialUrl("http://10.0.0.1/tarifas").valid).toBe(false);
      expect(validateOfficialUrl("http://192.168.1.1/tarifas").valid).toBe(false);
      expect(validateOfficialUrl("http://127.0.0.1/tarifas").valid).toBe(false);
      expect(validateOfficialUrl("http://169.254.169.254/latest/meta-data/").valid).toBe(false);
      // Integer / hex alternate IPv4 representations normalized by WHATWG URL
      expect(validateOfficialUrl("http://2130706433/").valid).toBe(false);
      expect(validateOfficialUrl("http://0x7f.0.0.1/").valid).toBe(false);
    });

    it("uses positive IPv6 Global Unicast validation and rejects non-global, unassigned, transition & doc ranges", () => {
      // Valid global unicast IPv6 addresses (2000::/3 outside excluded special ranges)
      expect(isPublicGlobalIpv6("2606:2800:220:1:248:1893:25c8:1946")).toBe(true);
      expect(isPublicGlobalIpv6("2001:4860:4860::8888")).toBe(true);
      expect(isPublicGlobalIpv6("2a00:1450:4003:813::200a")).toBe(true);
      expect(isPublicGlobalIpv6("2400::1")).toBe(true);
      expect(isPublicGlobalIpv6("2001:67c:2e8::1")).toBe(true);

      // Loopback, unspecified, link-local, ULA, multicast, NAT64, discard, site-local
      expect(isPublicGlobalIpv6("::")).toBe(false);
      expect(isPublicGlobalIpv6("::1")).toBe(false);
      expect(isPublicGlobalIpv6("fe80::1")).toBe(false);
      expect(isPublicGlobalIpv6("fec0::1")).toBe(false);
      expect(isPublicGlobalIpv6("fc00::1")).toBe(false);
      expect(isPublicGlobalIpv6("fd12:3456::1")).toBe(false);
      expect(isPublicGlobalIpv6("ff02::1")).toBe(false);
      expect(isPublicGlobalIpv6("64:ff9b::1")).toBe(false);
      expect(isPublicGlobalIpv6("100::1")).toBe(false);

      // IPv4-mapped / IPv4-compatible
      expect(isPublicGlobalIpv6("::ffff:127.0.0.1")).toBe(false);
      expect(isPublicGlobalIpv6("::ffff:10.0.0.1")).toBe(false);
      expect(isPublicGlobalIpv6("::ffff:169.254.169.254")).toBe(false);
      expect(isPublicGlobalIpv6("::ffff:93.184.216.34")).toBe(false);
      expect(isPublicGlobalIp("::ffff:7f00:1")).toBe(false);

      // Outside 2000::/3 global unicast allocation (e.g. 4000::/3, 8000::/3)
      expect(isPublicGlobalIpv6("4000::1")).toBe(false);
      expect(isPublicGlobalIpv6("8000::1")).toBe(false);
      expect(validateOfficialUrl("http://[4000::1]/tarifas").valid).toBe(false);

      // Special-purpose, transition, benchmarking & documentation prefixes inside 2000::/3
      expect(isPublicGlobalIpv6("2001::1")).toBe(false);       // Teredo 2001::/32
      expect(isPublicGlobalIpv6("2001:2::1")).toBe(false);     // Benchmarking 2001:2::/48
      expect(isPublicGlobalIpv6("2001:20::1")).toBe(false);    // ORCHIDv2 2001:20::/28
      expect(isPublicGlobalIpv6("2001:db8::1")).toBe(false);   // Documentation 2001:db8::/32
      expect(isPublicGlobalIpv6("2002:7f00:1::1")).toBe(false); // 6to4 transition embedding 127.0.0.1
      expect(isPublicGlobalIpv6("3fff::1")).toBe(false);       // Documentation RFC 9637 3fff::/20

      expect(validateOfficialUrl("http://[::1]/tarifas").valid).toBe(false);
      expect(validateOfficialUrl("http://[fe80::1]/tarifas").valid).toBe(false);
      expect(validateOfficialUrl("http://[::ffff:127.0.0.1]/tarifas").valid).toBe(false);
      expect(validateOfficialUrl("http://[2001:db8::1]/tarifas").valid).toBe(false);
      expect(validateOfficialUrl("http://[2002:7f00:1::1]/tarifas").valid).toBe(false);
    });

    it("rejects unauthorized ports and URLs with embedded credentials", () => {
      expect(validateOfficialUrl("https://parking.es:8080/tarifas").valid).toBe(false);
      expect(validateOfficialUrl("https://parking.es:3000/tarifas").valid).toBe(false);
      expect(validateOfficialUrl("http://parking.es:8443/tarifas").valid).toBe(false);
      expect(validateOfficialUrl("https://user:pass@parking.es/tarifas").valid).toBe(false);
      expect(validateOfficialUrl("https://token@parking.es/tarifas").valid).toBe(false);
      expect(validateOfficialUrl("file:///etc/passwd").valid).toBe(false);
      expect(validateOfficialUrl("ftp://parking.es/tarifas").valid).toBe(false);
    });

    it("validates and rejects unsafe candidate URLs in pipeline even when fetchPages is false", async () => {
      const provider = new OperatorDirectFeedProvider([
        {
          domain: "metadata",
          officialUrl: "http://169.254.169.254/latest/meta-data/",
          companyName: "SSRF Probe",
          airportIata: "MAD",
          modality: "valet",
          address: "",
          hasPublishedTariff: false,
        },
        {
          domain: "parkingreal.es",
          officialUrl: "https://parkingreal.es/tarifas",
          companyName: "Parking Real SL",
          airportIata: "MAD",
          modality: "valet",
          address: "Terminal T1",
          hasPublishedTariff: false,
        },
      ]);

      const res = await runMarketIngestionPipeline(
        TARGET_AIRPORTS.filter((a) => a.iataCode === "MAD"),
        provider,
        { fetchPages: false }
      );

      expect(res.rejectedUnsafeUrlCount).toBe(1);
      expect(res.records).toHaveLength(1);
      expect(res.records[0].domain).toBe("parkingreal.es");
    });
  });

  describe("A.2 DNS Resolution & DNS Rebinding Protection", () => {
    it("rejects DNS responses with mixed public and private records", async () => {
      const mixedDns = async (): Promise<DnsAddressRecord[]> => [
        { address: "93.184.216.34", family: 4 },
        { address: "10.0.0.42", family: 4 },
      ];
      const check = await resolveAndValidateDns("dual-record.es", mixedDns);
      expect(check.ok).toBe(false);

      let transportCalled = false;
      const res = await fetchOperatorPageWithCompliance("https://dual-record.es/tarifas", {
        dnsLookupImpl: mixedDns,
        pinnedTransportImpl: async () => {
          transportCalled = true;
          return { status: 200, headers: {}, body: "" };
        },
        sleepImpl: async () => {},
      });

      expect(res.fetched).toBe(false);
      expect(transportCalled).toBe(false);
    });

    it("pins the validated IP into the transport so DNS rebinding cannot hijack the connection", async () => {
      let dnsCallCount = 0;
      const pinnedIpsSeen: string[] = [];

      // Even if a subsequent DNS query at T+1ms would return 127.0.0.1,
      // fetchOperatorPageWithCompliance resolves once for robots and once for page,
      // and passes the exact validated pinnedIp to transport (preventing underlying socket re-resolution).
      const rebindingDns = async (): Promise<DnsAddressRecord[]> => {
        dnsCallCount++;
        return [{ address: "93.184.216.34", family: 4 }];
      };

      const res = await fetchOperatorPageWithCompliance("https://rebind-test.es/tarifas", {
        dnsLookupImpl: rebindingDns,
        pinnedTransportImpl: async ({ url, pinnedIp }) => {
          pinnedIpsSeen.push(pinnedIp);
          if (url.pathname === "/robots.txt") {
            return { status: 404, headers: { "content-type": "text/plain" }, body: "" };
          }
          return {
            status: 200,
            headers: { "content-type": "text/html" },
            body: "<html>1 día 25 EUR</html>",
          };
        },
        sleepImpl: async () => {},
      });

      expect(res.fetched).toBe(true);
      expect(pinnedIpsSeen).toEqual(["93.184.216.34", "93.184.216.34"]);
      expect(dnsCallCount).toBe(2);
    });
  });

  describe("A.3 Controlled Redirects", () => {
    it("blocks redirects to loopback (127.0.0.1), metadata (169.254.169.254), and local IPv6", async () => {
      const maliciousTargets = [
        "http://127.0.0.1/admin",
        "http://169.254.169.254/latest/meta-data/",
        "http://[::1]/secret",
        "http://[fe80::1]/secret",
      ];

      for (const target of maliciousTargets) {
        clearRobotsCache();
        const res = await fetchOperatorPageWithCompliance("https://public-park.es/tarifas", {
          dnsLookupImpl: PUBLIC_DNS,
          pinnedTransportImpl: async ({ url }) => {
            if (url.pathname === "/robots.txt") {
              return { status: 404, headers: {}, body: "" };
            }
            return { status: 302, headers: { location: target }, body: "" };
          },
          sleepImpl: async () => {},
        });
        expect(res.fetched).toBe(false);
        expect(res.reason).toMatch(/Redirección bloqueada/i);
      }
    });

    it("blocks HTTPS to HTTP protocol downgrade during redirects", async () => {
      const res = await fetchOperatorPageWithCompliance("https://secure-park.es/tarifas", {
        dnsLookupImpl: PUBLIC_DNS,
        pinnedTransportImpl: async ({ url }) => {
          if (url.pathname === "/robots.txt") {
            return { status: 404, headers: {}, body: "" };
          }
          return {
            status: 301,
            headers: { location: "http://secure-park.es/tarifas-http" },
            body: "",
          };
        },
        sleepImpl: async () => {},
      });

      expect(res.fetched).toBe(false);
      expect(res.reason).toContain("Downgrade de protocolo HTTPS a HTTP");
    });

    it("detects and aborts redirect loops", async () => {
      const res = await fetchOperatorPageWithCompliance("https://loop-park.es/a", {
        dnsLookupImpl: PUBLIC_DNS,
        pinnedTransportImpl: async ({ url }) => {
          if (url.pathname === "/robots.txt") {
            return { status: 404, headers: {}, body: "" };
          }
          if (url.pathname === "/a") {
            return { status: 302, headers: { location: "/b" }, body: "" };
          }
          return { status: 302, headers: { location: "/a" }, body: "" };
        },
        sleepImpl: async () => {},
      });

      expect(res.fetched).toBe(false);
      expect(res.reason).toContain("Bucle de redirecciones");
    });
  });

  describe("A.4 Bounded Download & MIME Validation", () => {
    it("rejects responses exceeding maxBytes and disallowed MIME types", async () => {
      const tooLarge = await fetchOperatorPageWithCompliance("https://big-park.es/tarifas", {
        dnsLookupImpl: PUBLIC_DNS,
        maxBytes: 1024,
        pinnedTransportImpl: async ({ url, maxBytes }) => {
          if (url.pathname === "/robots.txt") {
            return { status: 404, headers: {}, body: "" };
          }
          if (maxBytes <= 1024) {
            throw new Error(`Cuerpo de respuesta excede el límite de ${maxBytes} bytes`);
          }
          return { status: 200, headers: { "content-type": "text/html" }, body: "ok" };
        },
        sleepImpl: async () => {},
      });
      expect(tooLarge.fetched).toBe(false);
      expect(tooLarge.reason).toContain("excede el límite");

      clearRobotsCache();
      const badMime = await fetchOperatorPageWithCompliance("https://json-park.es/tarifas", {
        dnsLookupImpl: PUBLIC_DNS,
        pinnedTransportImpl: async ({ url, allowedContentTypes }) => {
          if (url.pathname === "/robots.txt") {
            return { status: 404, headers: {}, body: "" };
          }
          if (allowedContentTypes && !allowedContentTypes.includes("application/json")) {
            throw new Error("Content-Type no permitido: application/json");
          }
          return { status: 200, headers: { "content-type": "application/json" }, body: "{}" };
        },
        sleepImpl: async () => {},
      });
      expect(badMime.fetched).toBe(false);
      expect(badMime.reason).toContain("Content-Type no permitido");
    });
  });

  describe("A.5 RFC 9309 Robots.txt Compliance", () => {
    const runRobotsScenario = async (
      robotsHandler: (url: URL) => Promise<SafeHttpResponse>
    ) => {
      let pageRequested = false;
      const res = await fetchOperatorPageWithCompliance("https://robots-test.es/tarifas/vip", {
        dnsLookupImpl: PUBLIC_DNS,
        pinnedTransportImpl: async ({ url }) => {
          if (url.hostname === "robots-test.es" && url.pathname === "/robots.txt") {
            return robotsHandler(url);
          }
          if (url.hostname === "cdn.robots-test.es") {
            return robotsHandler(url);
          }
          pageRequested = true;
          return {
            status: 200,
            headers: { "content-type": "text/html" },
            body: "<html>1 día 30 EUR</html>",
          };
        },
        sleepImpl: async () => {},
      });
      return { res, pageRequested };
    };

    it("treats robots.txt 404 as unavailable/allow per RFC 9309", async () => {
      const { res, pageRequested } = await runRobotsScenario(async () => ({
        status: 404,
        headers: {},
        body: "",
      }));
      expect(res.fetched).toBe(true);
      expect(pageRequested).toBe(true);
    });

    it("applies conservative disallow on robots.txt 403 and 429", async () => {
      const s403 = await runRobotsScenario(async () => ({ status: 403, headers: {}, body: "" }));
      expect(s403.res.fetched).toBe(false);
      expect(s403.res.blockedByRobots).toBe(true);
      expect(s403.pageRequested).toBe(false);

      clearRobotsCache();
      const s429 = await runRobotsScenario(async () => ({ status: 429, headers: {}, body: "" }));
      expect(s429.res.fetched).toBe(false);
      expect(s429.res.blockedByRobots).toBe(true);
      expect(s429.pageRequested).toBe(false);
    });

    it("fails closed (disallow) on robots.txt 503 and network errors", async () => {
      const s503 = await runRobotsScenario(async () => ({ status: 503, headers: {}, body: "" }));
      expect(s503.res.fetched).toBe(false);
      expect(s503.res.blockedByRobots).toBe(true);
      expect(s503.pageRequested).toBe(false);

      clearRobotsCache();
      const netErr = await runRobotsScenario(async () => {
        throw new Error("ECONNRESET");
      });
      expect(netErr.res.fetched).toBe(false);
      expect(netErr.res.blockedByRobots).toBe(true);
      expect(netErr.pageRequested).toBe(false);
    });

    it("follows valid robots.txt redirect and applies Disallow rule to original host target path", async () => {
      const { res, pageRequested } = await runRobotsScenario(async (url) => {
        if (url.hostname === "robots-test.es") {
          return {
            status: 302,
            headers: { location: "https://cdn.robots-test.es/shared-robots.txt" },
            body: "",
          };
        }
        return {
          status: 200,
          headers: { "content-type": "text/plain" },
          body: "User-agent: *\nDisallow: /tarifas/\n",
        };
      });

      expect(res.fetched).toBe(false);
      expect(res.blockedByRobots).toBe(true);
      expect(pageRequested).toBe(false);
    });

    it("handles RFC 9309 consecutive User-agent lines and empty Disallow in specific group overriding *", () => {
      const txt = `
User-agent: *
Disallow: /

User-agent: AeroValetBot
User-agent: PartnerBot
Disallow:
`;
      // Specific group with empty Disallow overrides User-agent: * Disallow: /
      expect(validateRobotsRules(txt, "/tarifas", "AeroValetBot").allowed).toBe(true);
      expect(validateRobotsRules(txt, "/tarifas", "OtherBot").allowed).toBe(false);
    });

    it("recognizes empty specific group after wildcard Disallow: / and combines multiple matching specific groups", () => {
      // 1. Empty specific group after User-agent: * / Disallow: / -> allows access & overrides *
      const emptySpecificAfterWildcard = `
User-agent: *
Disallow: /

User-agent: AeroValetBot
`;
      expect(validateRobotsRules(emptySpecificAfterWildcard, "/tarifas", "AeroValetBot").allowed).toBe(true);
      // 2. Absence of specific group falls back to wildcard
      expect(validateRobotsRules(emptySpecificAfterWildcard, "/tarifas", "UnmatchedBot").allowed).toBe(false);

      // 3. Multiple matching specific groups are combined without merging wildcard rules
      const multipleSpecificGroups = `
User-agent: *
Disallow: /wildcard-blocked/

User-agent: AeroValetBot
Disallow: /grupo-uno/

User-agent: PartnerBot
User-agent: AeroValetBot/1.0
Disallow: /grupo-dos/
`;
      expect(validateRobotsRules(multipleSpecificGroups, "/grupo-uno/test", "AeroValetBot").allowed).toBe(false);
      expect(validateRobotsRules(multipleSpecificGroups, "/grupo-dos/test", "AeroValetBot").allowed).toBe(false);
      expect(validateRobotsRules(multipleSpecificGroups, "/wildcard-blocked/test", "AeroValetBot").allowed).toBe(true);
      expect(validateRobotsRules(multipleSpecificGroups, "/wildcard-blocked/test", "GenericCrawler").allowed).toBe(false);
    });
  });
});
