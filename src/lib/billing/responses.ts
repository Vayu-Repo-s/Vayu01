import "server-only";
import type { NextResponse } from "next/server";
import { z } from "zod";
import { apiError } from "@/lib/api/http";

/** Checkout and the portal take no input: an empty body or `{}`. */
export const emptyBodySchema = z.strictObject({});

export const billingDisabledResponse = (): NextResponse =>
  apiError("not_found", "Billing is not turned on.", { reason: "billing_disabled" });

export const billingMisconfiguredResponse = (): NextResponse =>
  apiError("unavailable", "Billing is not set up yet. Try again later.", { reason: "billing_misconfigured" });
