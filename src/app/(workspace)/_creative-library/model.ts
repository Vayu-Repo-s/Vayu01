import { isBillingRequired, pausedWriteMessage } from "../_billing/refresh";
import { z } from "zod";
import type { WorkspaceRole } from "@/lib/api/http";
import {
  LIBRARY_NAME_MAX,
  LIBRARY_OPTIONS_MAX,
  isSelectType,
  libraryCellValueSchema,
  libraryColumnSchema,
  tagGroupSchema,
  type LibraryCellValue,
  type LibraryColumn,
  type LibraryColumnType,
  type LibraryOptionInput,
  type LibraryTagGroup,
  type LibraryTagOption,
} from "@/lib/validation/creative-library";
import { isHttpsUrl } from "@/lib/validation/https-url";
import { roles as editorRoleLabels } from "../_analytics/model";

export const LIBRARY_PRESETS = ["7d", "14d", "30d", "90d"] as const;
export type LibraryPreset = (typeof LIBRARY_PRESETS)[number];
export type LibraryRangeMode = LibraryPreset | "custom";

export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_SEARCH_LENGTH = 200;
export const MAX_PERIOD_DAYS = 366;
export const MAX_TEXT_CELL_LENGTH = 2000;
const MAX_NUMBER_VALUE = 1_000_000_000_000_000;
const MAX_POSITION = 1_000_000_000;
const DAY_MS = 86_400_000;

export const LIBRARY_PRIVACY_NOTE =
  "Visible to all editors — do not store spend, ROAS, or private financial notes in custom columns.";

export const COLUMN_TYPE_LABELS: Readonly<Record<LibraryColumnType, string>> = {
  text: "Text",
  number: "Number",
  url: "URL",
  date: "Date",
  single_select: "Single select",
  multi_select: "Multi-select",
};

export const PRESET_LABELS: Readonly<Record<LibraryPreset, string>> = {
  "7d": "7d",
  "14d": "14d",
  "30d": "30d",
  "90d": "90d",
};

export const COLOR_SWATCHES = [
  "#f8532e",
  "#d97706",
  "#15803d",
  "#0f766e",
  "#1d4ed8",
  "#6d28d9",
  "#be185d",
  "#57534e",
] as const;

const HEX_COLOR = /^#[0-9A-Fa-f]{6}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const STRICT_NUMBER_INPUT = /^[+-]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|\.\d+)$/;

const idSchema = z.number().int().positive();
const rateSchema = z.number().nullable();
const editorRolesSchema = z.array(z.enum(["full", "hook", "body", "cta"]));

export const libraryEditorSchema = z.strictObject({
  editor_id: idSchema,
  display_name: z.string(),
  avatar_url: z.string().nullable(),
});
export type LibraryFilterEditor = z.infer<typeof libraryEditorSchema>;

const itemBaseFields = {
  ad_id: idSchema,
  name: z.string(),
  status: z.string().nullable(),
  thumbnail_url: z.string().nullable(),
  video_id: z.string().nullable(),
  creative_unit_key: z.string().nullable(),
  editors: z.array(
    z.strictObject({
      editor_id: idSchema,
      display_name: z.string(),
      avatar_url: z.string().nullable(),
      roles: editorRolesSchema,
    }),
  ),
  impressions: z.number(),
  thumbstop_rate: rateSchema,
  hold_rate: rateSchema,
  ctr: rateSchema,
  tag_option_ids: z.array(idSchema),
  cells: z.record(z.string().regex(/^[0-9]+$/), libraryCellValueSchema),
};

const editorItemSchema = z.strictObject(itemBaseFields);
const managerItemSchema = z.strictObject({
  ...itemBaseFields,
  campaign_name: z.string(),
  ad_set_name: z.string(),
  product_name: z.string().nullable(),
  spend: z.number(),
  revenue: z.number(),
  roas: rateSchema,
  cpa: rateSchema,
  currency: z.string().nullable(),
});

const responseBaseFields = {
  date_from: z.string(),
  date_to: z.string(),
  total: z.number().int().nonnegative(),
  columns: z.array(libraryColumnSchema),
  tagGroups: z.array(tagGroupSchema),
  editors: z.array(libraryEditorSchema),
  canManage: z.boolean(),
};

export const editorLibraryResponseSchema = z.strictObject({
  ...responseBaseFields,
  role: z.literal("editor"),
  items: z.array(editorItemSchema),
});

export const managerLibraryResponseSchema = z.strictObject({
  ...responseBaseFields,
  role: z.enum(["owner", "admin"]),
  items: z.array(managerItemSchema),
});

export type EditorLibraryItem = z.infer<typeof editorItemSchema>;
export type ManagerLibraryItem = z.infer<typeof managerItemSchema>;
export type LibraryItem = EditorLibraryItem | ManagerLibraryItem;

export type EditorLibraryResponse = z.infer<typeof editorLibraryResponseSchema>;
export type ManagerLibraryResponse = z.infer<typeof managerLibraryResponseSchema>;
export type LibraryResponse = EditorLibraryResponse | ManagerLibraryResponse;

export type LibraryFilterState = {
  mode: LibraryRangeMode;
  from: string;
  to: string;
  search: string;
  tagOptionIds: readonly number[];
  editorId: number | null;
  limit: number;
  offset: number;
};

export type LibraryOptionDraft = {
  /** Present for already-saved options; absent for newly added options. */
  id?: string;
  /** Client-side React list key only; never sent to the API. */
  key: string;
  label: string;
  color: string | null;
};

export function isManagerLibraryRole(role: WorkspaceRole): role is "owner" | "admin" {
  return role === "owner" || role === "admin";
}

export function parseLibraryResponse(raw: unknown, expectedRole: WorkspaceRole): LibraryResponse | null {
  const schema = expectedRole === "editor" ? editorLibraryResponseSchema : managerLibraryResponseSchema;
  const parsed = schema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function shiftIsoDay(isoDay: string, deltaDays: number): string {
  const base = utcDayMs(isoDay);
  if (base === null) return isoDay;
  return new Date(base + deltaDays * DAY_MS).toISOString().slice(0, 10);
}

export function defaultLibraryFilters(today: string): LibraryFilterState {
  return {
    mode: "30d",
    from: shiftIsoDay(today, -29),
    to: today,
    search: "",
    tagOptionIds: [],
    editorId: null,
    limit: DEFAULT_PAGE_LIMIT,
    offset: 0,
  };
}

function utcDayMs(value: string): number | null {
  if (!ISO_DATE.test(value)) return null;
  const [year, month, day] = value.split("-").map(Number);
  if (year === undefined || month === undefined || day === undefined) return null;
  const time = Date.UTC(year, month - 1, day);
  const check = new Date(time);
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day
    ? time
    : null;
}

export function customRangeError(from: string, to: string): string | null {
  const start = utcDayMs(from);
  const end = utcDayMs(to);
  if (start === null || end === null) return "Choose valid calendar dates.";
  if (start > end) return "Start date must be on or before the end date.";
  if ((end - start) / DAY_MS + 1 > MAX_PERIOD_DAYS) {
    return `Choose a range of ${MAX_PERIOD_DAYS} days or fewer.`;
  }
  return null;
}

/**
 * Builds the GET /creative-library query string.
 * Never sends `preset` alongside `from`/`to`.
 */
export function buildLibraryQueryString(filters: LibraryFilterState): string {
  const params = new URLSearchParams();
  if (filters.mode === "custom") {
    params.set("from", filters.from);
    params.set("to", filters.to);
  } else {
    params.set("preset", filters.mode);
  }

  const trimmedSearch = filters.search.trim().slice(0, MAX_SEARCH_LENGTH);
  if (trimmedSearch) params.set("search", trimmedSearch);

  const uniqueTags = Array.from(new Set(filters.tagOptionIds.filter((n) => Number.isSafeInteger(n) && n > 0))).sort(
    (a, b) => a - b,
  );
  if (uniqueTags.length > 0) params.set("tags", uniqueTags.join(","));

  if (filters.editorId !== null && Number.isSafeInteger(filters.editorId) && filters.editorId > 0) {
    params.set("editor_id", String(filters.editorId));
  }

  const limit = Math.min(1000, Math.max(1, Math.trunc(filters.limit || DEFAULT_PAGE_LIMIT)));
  params.set("limit", String(limit));

  const offset = Math.max(0, Math.trunc(filters.offset || 0));
  if (offset > 0) params.set("offset", String(offset));

  return params.toString();
}

export function toggleTagFilter(selected: readonly number[], optionId: number): number[] {
  return selected.includes(optionId)
    ? selected.filter((id) => id !== optionId)
    : [...selected, optionId].sort((a, b) => a - b);
}

export function sortByPosition<T extends { id: number; position: number }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => a.position - b.position || a.id - b.id);
}

export function visibleColumns(columns: readonly LibraryColumn[]): LibraryColumn[] {
  return sortByPosition(columns.filter((col) => col.is_visible));
}

export function clampPosition(value: number): number {
  return Math.max(-MAX_POSITION, Math.min(MAX_POSITION, value));
}

/**
 * Computes the midpoint between two neighbouring positions.
 * Pass `undefined` for `before` (moving to index 0) or `after` (moving to end).
 */
export function midpointPosition(before: number | undefined, after: number | undefined): number {
  if (before === undefined && after === undefined) return 1;
  if (before === undefined && after !== undefined) return clampPosition(after - 1);
  if (after === undefined && before !== undefined) return clampPosition(before + 1);
  return clampPosition((before! + after!) / 2);
}

export type ReorderMove = { id: number; position: number };

/**
 * Returns the minimal position updates needed to move `index` one slot up or down.
 * In the standard case (distinct neighbouring positions), returns a single midpoint PATCH.
 * If neighbouring rows share an identical position (e.g. concurrent insert tie), returns
 * evenly spaced positions for the new order so the requested move actually sticks.
 */
export function computeReorderMoves<T extends { id: number; position: number }>(
  items: readonly T[],
  index: number,
  direction: "up" | "down",
): ReorderMove[] {
  const ordered = sortByPosition(items);
  const target = direction === "up" ? index - 1 : index + 1;
  if (index < 0 || index >= ordered.length || target < 0 || target >= ordered.length) return [];

  const moved = ordered[index]!;
  const withoutMoved = ordered.filter((_, i) => i !== index);
  const before = target > 0 ? withoutMoved[target - 1] : undefined;
  const after = target < withoutMoved.length ? withoutMoved[target] : undefined;

  const canMidpoint =
    (before === undefined && after !== undefined && after.position > -MAX_POSITION) ||
    (after === undefined && before !== undefined && before.position < MAX_POSITION) ||
    (before !== undefined && after !== undefined && after.position > before.position);

  if (canMidpoint) {
    const nextPos = midpointPosition(before?.position, after?.position);
    const strictlyBetween =
      (before === undefined || nextPos > before.position) &&
      (after === undefined || nextPos < after.position);
    if (strictlyBetween && Number.isFinite(nextPos)) {
      return [{ id: moved.id, position: nextPos }];
    }
  }

  // Fallback for exact position ties or exhausted float precision: rebalance affected list cleanly.
  const reordered = [...withoutMoved];
  reordered.splice(target, 0, moved);
  return reordered.map((item, i) => ({ id: item.id, position: i + 1 }));
}

const numberFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 4 });
const integerFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const ratioFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

/** Rates returned by the Creative Library RPC are already percentage points (25 -> "25%"). */
export function formatRate(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return "—";
  return `${ratioFormat.format(rate)}%`;
}

export function formatImpressions(count: number): string {
  if (!Number.isFinite(count)) return "—";
  return integerFormat.format(count);
}

export function formatRatio(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return `${ratioFormat.format(value)}×`;
}

export function formatCurrencyAmount(value: number | null, currency: string | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  const code = currency?.trim().toUpperCase() || null;
  if (!code) return value === 0 ? "0" : numberFormat.format(value);
  try {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: code,
      currencyDisplay: "code",
    }).format(value);
  } catch {
    return `${code} ${numberFormat.format(value)}`;
  }
}

export function formatStatusLabel(status: string | null): string {
  if (!status || !status.trim()) return "Unknown";
  return status
    .trim()
    .toLowerCase()
    .replaceAll("_", " ")
    .replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

export function editorRoleBadge(role: string): string {
  return Object.hasOwn(editorRoleLabels, role)
    ? editorRoleLabels[role as keyof typeof editorRoleLabels]
    : role;
}

export function safeThumbnailUrl(url: string | null): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  return isHttpsUrl(trimmed) ? trimmed : null;
}

export function formatCellValue(column: LibraryColumn, value: LibraryCellValue | undefined): string {
  if (value === undefined) return "—";
  if (column.column_type === "single_select") {
    if (typeof value !== "string") return "—";
    return column.options.find((opt) => opt.id === value)?.label ?? "—";
  }
  if (column.column_type === "multi_select") {
    if (!Array.isArray(value) || value.length === 0) return "—";
    const labels = value
      .map((id) => column.options.find((opt) => opt.id === id)?.label)
      .filter((label): label is string => label !== undefined);
    return labels.length > 0 ? labels.join(", ") : "—";
  }
  if (column.column_type === "number") {
    return typeof value === "number" && Number.isFinite(value) ? numberFormat.format(value) : "—";
  }
  return typeof value === "string" && value.trim() !== "" ? value : "—";
}

export type CellNormalizationResult =
  | { kind: "ok"; value: LibraryCellValue | null }
  | { kind: "error"; message: string };

/** Validates and normalizes an inline cell edit before sending PUT /cells. */
export function normalizeCellInput(
  column: LibraryColumn,
  raw: string | number | readonly string[] | null,
): CellNormalizationResult {
  if (raw === null) return { kind: "ok", value: null };

  if (column.column_type === "multi_select") {
    const arr = Array.isArray(raw) ? raw : typeof raw === "string" && raw.trim() ? [raw.trim()] : [];
    const unique = Array.from(new Set(arr));
    if (unique.length === 0) return { kind: "ok", value: null };
    if (unique.length > LIBRARY_OPTIONS_MAX) {
      return { kind: "error", message: `Choose at most ${LIBRARY_OPTIONS_MAX} options.` };
    }
    const allowed = new Set(column.options.map((opt) => opt.id));
    if (unique.some((id) => !allowed.has(id))) {
      return { kind: "error", message: "Choose valid options from this column." };
    }
    return { kind: "ok", value: unique };
  }

  if (typeof raw === "number") {
    if (column.column_type !== "number") return { kind: "error", message: "Invalid value for this column." };
    if (!Number.isFinite(raw) || Math.abs(raw) > MAX_NUMBER_VALUE) {
      return { kind: "error", message: "Enter a valid number within range." };
    }
    return { kind: "ok", value: raw };
  }

  if (typeof raw !== "string") return { kind: "error", message: "Invalid value for this column." };
  const trimmed = raw.trim();
  if (trimmed === "") return { kind: "ok", value: null };

  if (column.column_type === "text") {
    if (trimmed.includes("\u0000")) return { kind: "error", message: "Text cannot contain control characters." };
    if ([...trimmed].length > MAX_TEXT_CELL_LENGTH) {
      return { kind: "error", message: `Enter at most ${MAX_TEXT_CELL_LENGTH} characters.` };
    }
    return { kind: "ok", value: trimmed };
  }

  if (column.column_type === "number") {
    if (!STRICT_NUMBER_INPUT.test(trimmed)) {
      return { kind: "error", message: "Enter a valid number (for example, 1,234.56)." };
    }
    const num = Number(trimmed.replaceAll(",", ""));
    if (!Number.isFinite(num) || Math.abs(num) > MAX_NUMBER_VALUE) {
      return { kind: "error", message: "Enter a valid number." };
    }
    return { kind: "ok", value: num };
  }

  if (column.column_type === "url") {
    if (!isHttpsUrl(trimmed)) return { kind: "error", message: "Enter an https:// link." };
    return { kind: "ok", value: trimmed };
  }

  if (column.column_type === "date") {
    if (utcDayMs(trimmed) === null) return { kind: "error", message: "Choose a valid YYYY-MM-DD date." };
    return { kind: "ok", value: trimmed };
  }

  if (column.column_type === "single_select") {
    const exists = column.options.some((opt) => opt.id === trimmed);
    if (!exists) return { kind: "error", message: "Choose a listed option." };
    return { kind: "ok", value: trimmed };
  }

  return { kind: "error", message: "Unsupported column type." };
}

/**
 * Converts column option drafts into the API PATCH/POST payload.
 * Preserves every existing option's `id` so cell values stay intact.
 */
export function buildColumnOptionsPatch(drafts: readonly LibraryOptionDraft[]): LibraryOptionInput[] {
  return drafts.map((draft) => {
    const color = draft.color && HEX_COLOR.test(draft.color) ? draft.color : null;
    const base: LibraryOptionInput = {
      label: draft.label.trim(),
      color,
    };
    return draft.id !== undefined ? { id: draft.id, ...base } : base;
  });
}

function optionsDiffer(
  original: LibraryColumn["options"],
  next: readonly LibraryOptionInput[],
): boolean {
  if (original.length !== next.length) return true;
  for (let i = 0; i < original.length; i++) {
    const prev = original[i]!;
    const curr = next[i]!;
    if (prev.id !== curr.id) return true;
    if (prev.label !== curr.label) return true;
    if ((prev.color ?? null) !== (curr.color ?? null)) return true;
  }
  return false;
}

export type ColumnUpdatePatch = {
  name?: string;
  options?: LibraryOptionInput[];
  is_visible?: boolean;
  expected_updated_at?: string;
};

/**
 * Builds a minimal PATCH payload containing ONLY fields that actually changed.
 * Omits `options` on rename/visibility-only saves; when `options` did change,
 * echoes `original.updated_at` verbatim (preserving microseconds).
 * Returns `null` when nothing changed.
 */
export function buildColumnUpdatePatch({
  original,
  name,
  isVisible,
  options,
}: {
  original: LibraryColumn;
  name: string;
  isVisible: boolean;
  options: readonly LibraryOptionDraft[];
}): ColumnUpdatePatch | null {
  const patch: ColumnUpdatePatch = {};
  const trimmedName = name.trim();
  if (trimmedName !== original.name) patch.name = trimmedName;
  if (isVisible !== original.is_visible) patch.is_visible = isVisible;
  if (isSelectType(original.column_type)) {
    const nextOptions = buildColumnOptionsPatch(options);
    if (optionsDiffer(original.options, nextOptions)) {
      patch.options = nextOptions;
      patch.expected_updated_at = original.updated_at;
    }
  }
  return Object.keys(patch).length > 0 ? patch : null;
}

/** Drops any active tag filter IDs that no longer exist in the latest `tagGroups`. */
export function pruneDeletedTagIds(
  selected: readonly number[],
  tagGroups: readonly LibraryTagGroup[],
): number[] {
  if (selected.length === 0) return [];
  const valid = new Set<number>();
  for (const group of tagGroups) {
    for (const option of group.options) valid.add(option.id);
  }
  return selected.filter((id) => valid.has(id));
}

export function validateColumnDraft({
  editing,
  name,
  type,
  options,
}: {
  editing: boolean;
  name: string;
  type: LibraryColumnType;
  options: readonly LibraryOptionDraft[];
}): string | null {
  const trimmedName = name.trim();
  if (!trimmedName) return "Enter a column name.";
  if ([...trimmedName].length > LIBRARY_NAME_MAX) {
    return `A name is at most ${LIBRARY_NAME_MAX} characters.`;
  }
  if (!isSelectType(type)) return null;
  if (!editing && options.length === 0) return "Add at least one option for select columns.";
  if (options.length > LIBRARY_OPTIONS_MAX) {
    return `A column has at most ${LIBRARY_OPTIONS_MAX} options.`;
  }
  const seenLabels = new Set<string>();
  const seenIds = new Set<string>();
  for (const option of options) {
    const label = option.label.trim();
    if (!label) return "Every option needs a label.";
    if ([...label].length > LIBRARY_NAME_MAX) {
      return `An option label is at most ${LIBRARY_NAME_MAX} characters.`;
    }
    const lower = label.toLowerCase();
    if (seenLabels.has(lower)) return `Option "${label}" is listed twice.`;
    seenLabels.add(lower);
    if (option.id !== undefined) {
      if (seenIds.has(option.id)) return "Duplicate option id detected.";
      seenIds.add(option.id);
    }
    if (option.color !== null && option.color !== "" && !HEX_COLOR.test(option.color)) {
      return "Use a #RRGGBB color.";
    }
  }
  return null;
}

export function isValidHexColor(value: string | null | undefined): value is string {
  return typeof value === "string" && HEX_COLOR.test(value);
}

function srgbToLinear(channel: number): number {
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(hex: string): number {
  const r = srgbToLinear(parseInt(hex.slice(1, 3), 16) / 255);
  const g = srgbToLinear(parseInt(hex.slice(3, 5), 16) / 255);
  const b = srgbToLinear(parseInt(hex.slice(5, 7), 16) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function wcagContrastRatio(lumA: number, lumB: number): number {
  return (Math.max(lumA, lumB) + 0.05) / (Math.min(lumA, lumB) + 0.05);
}

const WHITE_LUMINANCE = relativeLuminance("#ffffff");
const DARK_TEXT_HEX = "#1a1715";
const DARK_TEXT_LUMINANCE = relativeLuminance(DARK_TEXT_HEX);

/** Picks whichever of `#ffffff` or `#1a1715` has the higher WCAG contrast ratio against a `#RRGGBB` tag background. */
export function tagBadgeColors(color: string | null): { backgroundColor: string; color: string; borderColor: string } | null {
  if (!isValidHexColor(color)) return null;
  const bgLum = relativeLuminance(color);
  const textColor =
    wcagContrastRatio(bgLum, DARK_TEXT_LUMINANCE) > wcagContrastRatio(bgLum, WHITE_LUMINANCE)
      ? DARK_TEXT_HEX
      : "#ffffff";
  return {
    backgroundColor: color,
    color: textColor,
    borderColor: color,
  };
}

export function indexTagOptions(groups: readonly LibraryTagGroup[]): Map<number, { group: LibraryTagGroup; option: LibraryTagOption }> {
  const map = new Map<number, { group: LibraryTagGroup; option: LibraryTagOption }>();
  for (const group of groups) {
    for (const option of group.options) {
      map.set(option.id, { group, option });
    }
  }
  return map;
}

export function updateCellMap(
  cells: Record<string, LibraryCellValue>,
  columnId: number,
  value: LibraryCellValue | null,
): Record<string, LibraryCellValue> {
  const key = String(columnId);
  if (value === null) {
    const next = { ...cells };
    delete next[key];
    return next;
  }
  return { ...cells, [key]: value };
}

type ApiErrorPayload = {
  code?: string;
  reason?: string;
  message?: string;
  issues?: { path?: string; message?: string }[];
};

export function formatLibraryError(status: number, error?: ApiErrorPayload, canManage = false): string {
  if (status === 401) return "Your session expired. Sign in again.";
  if (isBillingRequired(status, error)) return pausedWriteMessage(canManage);
  if (status === 403) return "You no longer have permission to change the Creative Library.";
  if (status === 404) {
    if (error?.reason === "ad_not_found") return "This ad is no longer available. Reload to continue.";
    if (error?.reason === "column_not_found") return "This column was already removed. Reload to continue.";
    if (error?.reason === "tag_option_not_found") return "This tag was already removed. Reload to continue.";
    if (error?.reason === "workspace_not_found") return "This workspace is no longer available.";
    return error?.message || "This item could not be found. Reload and try again.";
  }
  if (status === 409) {
    if (error?.reason === "column_conflict") {
      return "Someone else updated this column. Your unsaved edits were discarded — showing the latest options so you can review and save again.";
    }
    return error?.message || "Someone else already added or changed that item. Reload and try again.";
  }
  if (status === 422) {
    if (error?.reason === "invalid_cell_value") {
      return "That value does not match this column's type. Check it and try again.";
    }
    return error?.message || "Check the entered values and try again.";
  }
  const issues = (error?.issues ?? [])
    .map((issue) => issue.message)
    .filter((msg): msg is string => Boolean(msg));
  if (issues.length > 0) return issues.slice(0, 3).join(" ");
  return error?.message || "Could not complete the request. Check your connection and try again.";
}

export function paginationBounds(total: number, limit: number, offset: number): {
  start: number;
  end: number;
  hasPrev: boolean;
  hasNext: boolean;
} {
  if (total <= 0) return { start: 0, end: 0, hasPrev: false, hasNext: false };
  const safeLimit = Math.max(1, limit);
  const start = Math.min(offset + 1, total);
  const end = Math.min(offset + safeLimit, total);
  return {
    start,
    end,
    hasPrev: offset > 0,
    hasNext: offset + safeLimit < total,
  };
}
