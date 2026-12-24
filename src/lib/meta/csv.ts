/**
 * Meta Ads Manager CSV import (ad level, broken down by Day).
 *
 * Export settings the file must use:
 *   - Level: Ads, Breakdown: Time -> Day, no other breakdowns
 *   - Include the Campaign ID, Ad set ID and Ad ID columns
 *   - Dates as YYYY-MM-DD (Ads Manager's default "Day" format)
 *
 * Purchases follow the workspace's purchase_action_type: "Purchases" /
 * "Purchases conversion value" for omni_purchase, the "Website ..." columns
 * for the pixel type.
 *
 * Real exports also carry columns this parser ignores: a second "Ad set
 * name" (the first is used), "Result value type" twice, ranking columns with
 * "-" and delivery statuses such as not_delivering or rejected.
 *
 * Partial exports are safe: a metric column missing from the header is left
 * out of the rows entirely, so re-importing never overwrites a value already
 * synced from Meta with 0. (New rows get the column default, 0.) Amount spent
 * is required. Empty cells in a present column mean 0, as Ads Manager shows.
 */
import { isIsoDate } from "./dates";
import { decimalToCount, parseDecimal, watchTimeTotal } from "./numbers";
import type { DailyAdRow, MetricPatch, PurchaseActionType } from "./types";

export const MAX_CSV_ROWS = 50_000;

/** RFC 4180 parser: quoted fields, "" escapes, CRLF/LF, leading BOM. */
export function parseCsv(text: string): string[][] {
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < input.length; i += 1) {
    const char = input[i];
    if (inQuotes) {
      if (char === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"') {
      inQuotes = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && input[i + 1] === "\n") i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += char;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((cell) => cell.trim() !== ""));
}

function normaliseHeader(header: string): string {
  return header.trim().toLowerCase().replace(/\s+/g, " ");
}

type MetricColumn = Exclude<keyof MetricPatch, "spend" | "watch_time_sec_total"> | "avg_play_time";

/** Accepted header spellings per metric (first match wins). Spend is matched separately: its header carries the currency. */
function metricHeaders(purchaseActionType: PurchaseActionType): ReadonlyArray<readonly [MetricColumn, readonly string[]]> {
  const pixel = purchaseActionType === "offsite_conversion.fb_pixel_purchase";
  return [
    ["impressions", ["impressions"]],
    ["reach", ["reach"]],
    ["video_3s_views", ["3-second video plays"]],
    // Newer Ads Manager exports name the ThruPlay column "15-second ThruPlays"
    // (same metric: plays to completion or at least 15 seconds).
    ["thruplays", ["thruplays", "15-second thruplays"]],
    ["video_plays", ["video plays"]],
    ["video_p25_views", ["video plays at 25%"]],
    ["video_p50_views", ["video plays at 50%"]],
    ["video_p75_views", ["video plays at 75%"]],
    ["video_p95_views", ["video plays at 95%"]],
    ["video_p100_views", ["video plays at 100%"]],
    ["avg_play_time", ["video average play time"]],
    ["outbound_clicks", ["outbound clicks"]],
    ["inline_link_clicks", ["link clicks"]],
    ["landing_page_views", ["landing page views", "website landing page views"]],
    ["add_to_cart", pixel ? ["website adds to cart"] : ["adds to cart"]],
    ["purchases", pixel ? ["website purchases"] : ["purchases"]],
    ["purchase_value", pixel ? ["website purchases conversion value"] : ["purchases conversion value"]],
  ];
}

class RowError extends Error {}

const SPEND_HEADER_RE = /^amount spent(?: \(([a-z]{3})\))?$/;

export type CsvImportParse =
  | {
      kind: "ok";
      /** ISO 4217 code from "Amount spent (XXX)" or a Currency column, if present. */
      currency: string | null;
      rows: DailyAdRow[];
      /** Totals/summary rows without an Ad ID. */
      skippedRows: number;
      warnings: string[];
    }
  | { kind: "error"; errors: string[] };

const MAX_REPORTED_ERRORS = 20;

export function parseMetaAdsCsv({
  text,
  purchaseActionType,
}: {
  text: string;
  purchaseActionType: PurchaseActionType;
}): CsvImportParse {
  const table = parseCsv(text);
  const [headerRow, ...body] = table;
  if (headerRow === undefined) return { kind: "error", errors: ["The file is empty."] };
  if (body.length > MAX_CSV_ROWS) {
    return { kind: "error", errors: [`The file has ${body.length} rows; the limit is ${MAX_CSV_ROWS}. Split the date range.`] };
  }

  const headers = headerRow.map(normaliseHeader);
  const indexOf = (names: readonly string[]): number => {
    for (const name of names) {
      const index = headers.indexOf(name);
      if (index !== -1) return index;
    }
    return -1;
  };

  const errors: string[] = [];
  const warnings: string[] = [];

  // Day column (or equal Reporting starts / ends, which is the same thing).
  const dayIndex = indexOf(["day", "date"]);
  const startsIndex = indexOf(["reporting starts"]);
  const endsIndex = indexOf(["reporting ends"]);
  if (dayIndex === -1 && (startsIndex === -1 || endsIndex === -1)) {
    errors.push('Missing a "Day" column. Export with Breakdown -> Time -> Day.');
  }

  const required = {
    campaignId: indexOf(["campaign id"]),
    adSetId: indexOf(["ad set id"]),
    adId: indexOf(["ad id"]),
  };
  if (required.campaignId === -1) errors.push('Missing "Campaign ID" column. Add it under Customize columns -> Settings.');
  if (required.adSetId === -1) errors.push('Missing "Ad set ID" column.');
  if (required.adId === -1) errors.push('Missing "Ad ID" column.');

  const names = {
    campaign: indexOf(["campaign name"]),
    adSet: indexOf(["ad set name"]),
    ad: indexOf(["ad name"]),
  };

  const spendIndex = headers.findIndex((h) => SPEND_HEADER_RE.test(h));
  if (spendIndex === -1) errors.push('Missing "Amount spent" column.');
  const spendCurrency = spendIndex === -1 ? undefined : SPEND_HEADER_RE.exec(headers[spendIndex] ?? "")?.[1];
  const currencyIndex = indexOf(["currency"]);

  const metricIndex = new Map<MetricColumn, number>();
  for (const [column, spellings] of metricHeaders(purchaseActionType)) {
    const index = indexOf(spellings);
    if (index === -1) {
      warnings.push(`Column "${spellings[0] ?? column}" not in the file; ${column} is left unchanged (0 for new rows).`);
    } else {
      metricIndex.set(column, index);
    }
  }
  if (metricIndex.has("avg_play_time") && !metricIndex.has("video_plays")) {
    warnings.push('"Video average play time" needs "Video plays"; watch time is left unchanged.');
  }
  if (errors.length > 0) return { kind: "error", errors };

  const cell = (row: string[], index: number): string => (index === -1 ? "" : (row[index] ?? "").trim());
  const rowErrors: string[] = [];
  const addRowError = (line: number, message: string) => {
    if (rowErrors.length < MAX_REPORTED_ERRORS) rowErrors.push(`Row ${line}: ${message}`);
    else if (rowErrors.length === MAX_REPORTED_ERRORS) rowErrors.push("More errors not shown.");
  };

  let currency: string | null = spendCurrency ? spendCurrency.toUpperCase() : null;
  const rows: DailyAdRow[] = [];
  const seen = new Map<string, number>();
  let skippedRows = 0;

  body.forEach((row, i) => {
    const line = i + 2; // 1-based, after the header
    const adId = cell(row, required.adId);
    if (adId === "") {
      skippedRows += 1; // Ads Manager adds a totals row without IDs
      return;
    }
    const campaignId = cell(row, required.campaignId);
    const adSetId = cell(row, required.adSetId);
    const ids = { campaignId, adSetId, adId };
    const badId = Object.entries(ids).find(([, value]) => !/^\d+$/.test(value));
    if (badId) {
      addRowError(line, `${badId[0]} "${badId[1]}" is not a numeric Meta id (did a spreadsheet turn it into 1.23E+16?).`);
      return;
    }

    let date = dayIndex === -1 ? cell(row, startsIndex) : cell(row, dayIndex);
    if (dayIndex === -1 && cell(row, endsIndex) !== date) {
      addRowError(line, "Reporting starts and ends differ; export with a Day breakdown.");
      return;
    }
    date = date.slice(0, 10);
    if (!isIsoDate(date)) {
      addRowError(line, `date "${date}" is not YYYY-MM-DD.`);
      return;
    }

    if (currencyIndex !== -1) {
      const rowCurrency = cell(row, currencyIndex).toUpperCase();
      if (rowCurrency !== "") {
        if (!/^[A-Z]{3}$/.test(rowCurrency)) {
          addRowError(line, `currency "${rowCurrency}" is not a 3-letter code.`);
          return;
        }
        if (currency !== null && currency !== rowCurrency) {
          addRowError(line, `currency ${rowCurrency} differs from ${currency}; one currency per ad account.`);
          return;
        }
        currency = rowCurrency;
      }
    }

    const key = `${adId}|${date}`;
    const firstLine = seen.get(key);
    if (firstLine !== undefined) {
      addRowError(line, `duplicate ad ${adId} on ${date} (first on row ${firstLine}). Remove extra breakdowns.`);
      return;
    }
    seen.set(key, line);

    const decimalAtIndex = (index: number, label: string): string => {
      const parsed = parseDecimal(cell(row, index));
      switch (parsed.kind) {
        case "ok":
          return parsed.value;
        case "empty":
          return "0";
        case "invalid":
          throw new RowError(`${headerRow[index] ?? label} "${parsed.raw}" is not a non-negative number.`);
        default: {
          const unreachable: never = parsed;
          return unreachable;
        }
      }
    };

    // Only columns present in the header end up in `metrics`.
    const metrics: MetricPatch = {};
    try {
      metrics.spend = decimalAtIndex(spendIndex, "spend");
      const decimals = new Map<MetricColumn, string>();
      for (const [column, index] of metricIndex) decimals.set(column, decimalAtIndex(index, column));
      for (const [column, value] of decimals) {
        switch (column) {
          case "avg_play_time":
            break;
          case "purchase_value":
            metrics.purchase_value = value;
            break;
          default:
            metrics[column] = decimalToCount(value);
        }
      }
      const avg = decimals.get("avg_play_time");
      if (avg !== undefined && metrics.video_plays !== undefined) {
        metrics.watch_time_sec_total = watchTimeTotal(avg, metrics.video_plays);
      }
    } catch (error) {
      if (error instanceof RowError) {
        addRowError(line, error.message);
        return;
      }
      throw error;
    }

    rows.push({
      metaCampaignId: campaignId,
      campaignName: cell(row, names.campaign) || campaignId,
      metaAdSetId: adSetId,
      adSetName: cell(row, names.adSet) || adSetId,
      metaAdId: adId,
      adName: cell(row, names.ad) || adId,
      date,
      metrics,
      raw: null,
      rankings: null,
    });
  });

  if (rowErrors.length > 0) return { kind: "error", errors: rowErrors };
  if (rows.length === 0) return { kind: "error", errors: ["No ad rows found in the file."] };
  return { kind: "ok", currency, rows, skippedRows, warnings };
}
