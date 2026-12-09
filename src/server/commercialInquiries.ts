/**
 * Server Action entrypoint for commercial inquiries.
 * Accepts ONLY validated `params` from clients (never dependency/identity overrides).
 */

"use server";

import {
  executeCommercialInquiry,
  type CommercialInquiryInput,
  type CommercialInquiryResponse,
} from "./commercialInquiriesCore";

export type { CommercialInquiryInput, CommercialInquiryResponse };

export async function submitCommercialInquiryAction(
  params: CommercialInquiryInput
): Promise<CommercialInquiryResponse> {
  return executeCommercialInquiry(params);
}
