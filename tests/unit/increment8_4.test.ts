/**
 * Block D Mandatory Tests: Structured Modality Enforcement
 * across Domain Filters, Demo Catalog, and UI Components.
 */

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it, expect, vi } from "vitest";
import type { FacilityWithServices } from "@/types/domain";
import { filterByModality } from "@/lib/search/filters";
import { SYNTHETIC_DEMO_CATALOG, getDemoSyntheticFacilities } from "@/data/demoCatalog";
import { ParkingCard } from "@/components/ParkingCard";
import { ParkingDetailModal } from "@/components/ParkingDetailModal";
import { ComparisonModal } from "@/components/ComparisonModal";

// Avoid Next.js Image internal loader requirements in static markup tests
vi.mock("next/image", () => ({
  default: (props: Record<string, unknown>) =>
    React.createElement("img", { src: String(props.src), alt: String(props.alt ?? "") }),
}));

function makeFacility(
  id: string,
  name: string,
  modality: "valet" | "shuttle" | null,
  serviceName = "Parking Service"
): FacilityWithServices {
  return {
    id,
    operator_id: `op-${id}`,
    airport_id: "a0000000-0000-4000-a000-000000000001",
    name,
    address: "Terminal T1",
    latitude: null,
    longitude: null,
    total_capacity: 50,
    operational_buffer: 5,
    modality,
    feature_ev_charging: "unknown",
    feature_car_wash: "unknown",
    feature_covered: "unknown",
    feature_cctv_24h: "unknown",
    active: true,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    operator: { id: `op-${id}`, name: `Op ${name}`, currency: "EUR" },
    services: [
      {
        id: `srv-${id}`,
        facility_id: id,
        name: serviceName,
        description: null,
        price_amount: 2000,
        currency: "EUR",
        pricing_unit: "per_day",
        active: true,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      },
    ],
    server_quote: null,
  };
}

describe("Block D — Structured Modality Enforcement", () => {
  it("filterByModality ignores facility and service commercial names and excludes null modality", () => {
    const unclassifiedNamedValet = makeFacility(
      "null-valet",
      "Super Valet VIP Aparcacoches",
      null,
      "Valet Express"
    );
    const structuredShuttleNamedValet = makeFacility(
      "shuttle-named-valet",
      "Valet Brand Shuttle",
      "shuttle"
    );
    const structuredValetNamedShuttle = makeFacility(
      "valet-named-shuttle",
      "Shuttle Brand Parking",
      "valet"
    );

    const list = [
      unclassifiedNamedValet,
      structuredShuttleNamedValet,
      structuredValetNamedShuttle,
    ];

    expect(filterByModality(list, "valet").map((f) => f.id)).toEqual([
      "valet-named-shuttle",
    ]);
    expect(filterByModality(list, "shuttle").map((f) => f.id)).toEqual([
      "shuttle-named-valet",
    ]);
  });

  it("demoCatalog defines explicit structured modality on every public entry", () => {
    for (const entry of SYNTHETIC_DEMO_CATALOG) {
      expect(["valet", "shuttle"]).toContain(entry.facility.modality);
    }
    const { verifiedFacilities, manualConsultationFacilities } = getDemoSyntheticFacilities(
      "a0000000-0000-4000-a000-000000000001",
      "2026-11-01T10:00:00Z",
      "2026-11-04T10:00:00Z"
    );
    for (const f of [...verifiedFacilities, ...manualConsultationFacilities]) {
      expect(["valet", "shuttle"]).toContain(f.modality);
    }
  });

  it("ParkingCard, ParkingDetailModal, and ComparisonModal never deduce modality from commercial names", () => {
    const unclassified = makeFacility("u1", "VIP Valet Terminal T4", null, "Servicio Valet");
    const realShuttleWithValetName = makeFacility("s1", "Valet Brand Parking", "shuttle");

    const cardUnclassified = renderToStaticMarkup(
      React.createElement(ParkingCard, {
        facility: unclassified,
        entryAt: "2027-06-10T10:00:00Z",
        exitAt: "2027-06-12T10:00:00Z",
      })
    );
    expect(cardUnclassified).toContain("Modalidad pendiente");
    expect(cardUnclassified).not.toContain("Valet en Terminal");
    expect(cardUnclassified).not.toContain("Lanzadera Shuttle");

    const cardShuttle = renderToStaticMarkup(
      React.createElement(ParkingCard, {
        facility: realShuttleWithValetName,
        entryAt: "2027-06-10T10:00:00Z",
        exitAt: "2027-06-12T10:00:00Z",
      })
    );
    expect(cardShuttle).toContain("Lanzadera Shuttle");
    expect(cardShuttle).not.toContain("Valet en Terminal");

    const detailUnclassified = renderToStaticMarkup(
      React.createElement(ParkingDetailModal, {
        facility: unclassified,
        entryAt: "2027-06-10T10:00:00Z",
        exitAt: "2027-06-12T10:00:00Z",
        onClose: () => {},
        onProceed: () => {},
      })
    );
    expect(detailUnclassified).toContain("Modalidad pendiente");
    expect(detailUnclassified).not.toContain("Valet en Terminal");

    const compareHtml = renderToStaticMarkup(
      React.createElement(ComparisonModal, {
        facilities: [unclassified, realShuttleWithValetName],
        entryAt: "2027-06-10T10:00:00Z",
        exitAt: "2027-06-12T10:00:00Z",
        onClose: () => {},
        onRemoveFacility: () => {},
        onSelectFacility: () => {},
      })
    );
    expect(compareHtml).toContain("Modalidad pendiente");
    expect(compareHtml).toContain("Lanzadera Shuttle");
    expect(compareHtml).not.toContain("Valet en Terminal");
  });
});
