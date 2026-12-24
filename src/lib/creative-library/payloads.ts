import "server-only";
import { z } from "zod";
import { EDITOR_ROLES } from "@/lib/analytics/query";
import { storedAvatar } from "@/lib/analytics/payloads";
import { libraryCellValueSchema } from "@/lib/validation/creative-library";

/**
 * What get_creative_library_items returns, one strict schema per audience.
 * The editor schema has no financial key and no campaign, ad set or product
 * name, so any of them (or the other audience's payload) fails the parse and
 * the route answers 500 instead of leaking it.
 */

const id = z.number().int().positive();
/** Percent, e.g. 25.5; null without a denominator. */
const rate = z.number().nullable();

/** The "Filter by editor" list: active editors, these three fields only, the same for every role. */
export const libraryEditorsSchema = z.array(
  z.strictObject({ editor_id: id, display_name: z.string(), avatar_url: storedAvatar }),
);
export type LibraryEditor = z.infer<typeof libraryEditorsSchema>[number];

const itemFields = {
  ad_id: id,
  name: z.string(),
  status: z.string().nullable(),
  thumbnail_url: z.string().nullable(),
  video_id: z.string().nullable(),
  creative_unit_key: z.string().nullable(),
  editors: z.array(
    z.strictObject({
      editor_id: id,
      display_name: z.string(),
      avatar_url: storedAvatar,
      roles: z.array(z.enum(EDITOR_ROLES)),
    }),
  ),
  impressions: z.number(),
  /** 3-second views / impressions. */
  thumbstop_rate: rate,
  /** ThruPlays / 3-second views. */
  hold_rate: rate,
  /** Outbound clicks / impressions. */
  ctr: rate,
  tag_option_ids: z.array(id),
  /** Custom values by column id; an empty cell has no key. */
  cells: z.record(z.string().regex(/^[0-9]+$/), libraryCellValueSchema),
};

const editorItemSchema = z.strictObject(itemFields);
const managerItemSchema = z.strictObject({
  ...itemFields,
  campaign_name: z.string(),
  ad_set_name: z.string(),
  product_name: z.string().nullable(),
  /** In `currency`, which may differ between ad accounts: never add across currencies. */
  spend: z.number(),
  revenue: z.number(),
  roas: rate,
  cpa: rate,
  currency: z.string().nullable(),
});

const pageFields = { date_from: z.iso.date(), date_to: z.iso.date(), total: z.number().int().nonnegative() };

export const editorLibrarySchema = z.strictObject({
  ...pageFields,
  role: z.literal("editor"),
  items: z.array(editorItemSchema),
});
export const managerLibrarySchema = z.strictObject({
  ...pageFields,
  role: z.enum(["owner", "admin"]),
  items: z.array(managerItemSchema),
});

export type EditorLibraryItem = z.infer<typeof editorItemSchema>;
export type ManagerLibraryItem = z.infer<typeof managerItemSchema>;
